// us-east-1: things CloudFront needs from N. Virginia (WAF WebACL, optional ACM certificate) + AWS Budgets.
import { Stack, StackProps, CfnOutput } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as budgets from 'aws-cdk-lib/aws-budgets';

export interface EdgeStackProps extends StackProps {
  name: string;
  domainName?: string;
  alertEmail?: string;
}

const managed = (name: string, priority: number, exclude: string[] = []): wafv2.CfnWebACL.RuleProperty => ({
  name, priority, overrideAction: { none: {} },
  statement: { managedRuleGroupStatement: { vendorName: 'AWS', name, ...(exclude.length ? { ruleActionOverrides: exclude.map((n) => ({ name: n, actionToUse: { count: {} } })) } : {}) } },
  visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: name, sampledRequestsEnabled: true },
});

const rateRule = (name: string, priority: number, limit: number, paths: string[]): wafv2.CfnWebACL.RuleProperty => {
  const match = (p: string): wafv2.CfnWebACL.StatementProperty => ({
    byteMatchStatement: { fieldToMatch: { uriPath: {} }, positionalConstraint: 'STARTS_WITH', searchString: p, textTransformations: [{ priority: 0, type: 'NONE' }] },
  });
  return {
    name, priority, action: { block: {} },
    statement: { rateBasedStatement: { limit, aggregateKeyType: 'IP', scopeDownStatement: paths.length > 1 ? { orStatement: { statements: paths.map(match) } } : match(paths[0]) } },
    visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: name, sampledRequestsEnabled: true },
  };
};

export class EdgeStack extends Stack {
  readonly webAclArn: string;
  readonly certificate?: acm.ICertificate;

  constructor(scope: Construct, id: string, props: EdgeStackProps) {
    super(scope, id, props);

    const acl = new wafv2.CfnWebACL(this, 'WebAcl', {
      name: `${props.name}-cloudfront`, scope: 'CLOUDFRONT', defaultAction: { allow: {} },
      visibilityConfig: { cloudWatchMetricsEnabled: true, metricName: `${props.name}-waf`, sampledRequestsEnabled: true },
      rules: [
        // Per IP per 5 minutes. LINE/Opn deliver webhooks from a few IPs, so their limit is higher.
        rateRule('RateLimitBookings', 0, 100, ['/api/bookings', '/api/admin/login']),
        rateRule('RateLimitWebhooks', 1, 2000, ['/webhooks']),
        managed('AWSManagedRulesAmazonIpReputationList', 2),
        // SizeRestrictions_BODY counted only: admin settings/booking JSON can exceed 8 KB.
        managed('AWSManagedRulesCommonRuleSet', 3, ['SizeRestrictions_BODY']),
        managed('AWSManagedRulesKnownBadInputsRuleSet', 4),
      ],
    });
    this.webAclArn = acl.attrArn;

    if (props.domainName) {
      this.certificate = new acm.Certificate(this, 'Certificate', {
        domainName: props.domainName, subjectAlternativeNames: [`www.${props.domainName}`], validation: acm.CertificateValidation.fromDns(),
      });
    }

    if (props.alertEmail) {
      // One monthly cost budget: email at $20 actual (40 %), $50 actual (100 %) and $50 forecast.
      const subscribers = [{ subscriptionType: 'EMAIL', address: props.alertEmail }];
      new budgets.CfnBudget(this, 'MonthlyBudget', {
        budget: { budgetName: `${props.name}-monthly`, budgetType: 'COST', timeUnit: 'MONTHLY', budgetLimit: { amount: 50, unit: 'USD' } },
        notificationsWithSubscribers: [
          { notification: { notificationType: 'ACTUAL', comparisonOperator: 'GREATER_THAN', threshold: 40, thresholdType: 'PERCENTAGE' }, subscribers },
          { notification: { notificationType: 'ACTUAL', comparisonOperator: 'GREATER_THAN', threshold: 100, thresholdType: 'PERCENTAGE' }, subscribers },
          { notification: { notificationType: 'FORECASTED', comparisonOperator: 'GREATER_THAN', threshold: 100, thresholdType: 'PERCENTAGE' }, subscribers },
        ],
      });
    }

    new CfnOutput(this, 'WebAclArn', { value: acl.attrArn });
  }
}
