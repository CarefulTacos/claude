// A tiny in-process stand-in for the DynamoDB DocumentClient. It understands exactly the
// expressions backend/src/repo/dynamo.js uses (and fails loudly on anything else), so the
// repository contract and key design can be tested without DynamoDB Local (no Docker here).
const clone = (v) => (v === undefined ? v : structuredClone(v));

function err(name, msg = name) { const e = new Error(msg); e.name = name; return e; }

export function fakeDynamo() {
  const items = new Map(); // `${PK}\u0000${SK}` -> item
  const k = (key) => `${key.PK}\u0000${key.SK}`;
  const log = [];

  const resolve = (expr, names = {}) => expr.replace(/#\w+/g, (m) => { if (!(m in names)) throw new Error('unknown name ' + m); return names[m]; });

  function cond(expr, item, values, names) {
    if (!expr) return true;
    const e = resolve(expr, names);
    return e.split(' OR ').some((part) => {
      part = part.trim();
      let m;
      if ((m = /^attribute_not_exists\((\w+)\)$/.exec(part))) return !item || item[m[1]] === undefined;
      if ((m = /^(\w+) = (:\w+)$/.exec(part))) return !!item && item[m[1]] === values[m[2]];
      if ((m = /^(\w+) < (:\w+)$/.exec(part))) return !!item && item[m[1]] < values[m[2]];
      throw new Error('fake dynamo: unsupported condition ' + part);
    });
  }

  function applyUpdate(item, expr, values, names) {
    const e = resolve(expr, names);
    const m = /^(?:SET (.+?))?\s*(?:ADD (.+))?$/.exec(e.trim());
    if (!m) throw new Error('fake dynamo: unsupported update ' + e);
    if (m[1]) for (const a of m[1].split(',')) { const [f, v] = a.split('=').map((s) => s.trim()); item[f] = clone(values[v]); }
    if (m[2]) for (const a of m[2].split(',')) { const [f, v] = a.trim().split(/\s+/); item[f] = (item[f] || 0) + values[v]; }
    return item;
  }

  function query(input) {
    const v = input.ExpressionAttributeValues;
    const kc = input.KeyConditionExpression;
    let m, pkName, skName, test = () => true;
    if ((m = /^(\w+) = (:\w+)$/.exec(kc))) pkName = m[1];
    else if ((m = /^(\w+) = (:\w+) AND (\w+) BETWEEN (:\w+) AND (:\w+)$/.exec(kc))) { pkName = m[1]; skName = m[3]; const [a, b] = [v[m[4]], v[m[5]]]; test = (it) => it[skName] >= a && it[skName] <= b; }
    else if ((m = /^(\w+) = (:\w+) AND begins_with\((\w+), (:\w+)\)$/.exec(kc))) { pkName = m[1]; skName = m[3]; const p = v[m[4]]; test = (it) => String(it[skName]).startsWith(p); }
    else throw new Error('fake dynamo: unsupported key condition ' + kc);
    const expectedPk = { PK: undefined, GSI1PK: 'GSI1', GSI2PK: 'GSI2' }[pkName];
    if ((input.IndexName || undefined) !== expectedPk) throw new Error(`fake dynamo: ${pkName} queried on index ${input.IndexName}`);
    const sk = skName || { PK: 'SK', GSI1PK: 'GSI1SK', GSI2PK: 'GSI2SK' }[pkName];
    let out = [...items.values()].filter((it) => it[pkName] === v[m[2]] && it[sk] !== undefined && test(it));
    out.sort((a, b) => String(a[sk]).localeCompare(String(b[sk])));
    if (input.ScanIndexForward === false) out.reverse();
    if (input.Limit) out = out.slice(0, input.Limit);
    return { Items: out.map(clone) };
  }

  function exec(name, input) {
    switch (name) {
      case 'GetCommand': return { Item: clone(items.get(k(input.Key))) };
      case 'PutCommand': {
        const cur = items.get(k(input.Item));
        if (!cond(input.ConditionExpression, cur, input.ExpressionAttributeValues || {}, input.ExpressionAttributeNames)) throw err('ConditionalCheckFailedException');
        items.set(k(input.Item), clone(input.Item));
        return {};
      }
      case 'DeleteCommand': items.delete(k(input.Key)); return {};
      case 'UpdateCommand': {
        const cur = items.get(k(input.Key));
        if (!cond(input.ConditionExpression, cur, input.ExpressionAttributeValues || {}, input.ExpressionAttributeNames)) throw err('ConditionalCheckFailedException');
        const next = applyUpdate(clone(cur) || { ...input.Key }, input.UpdateExpression, input.ExpressionAttributeValues || {}, input.ExpressionAttributeNames);
        items.set(k(input.Key), next);
        return { Attributes: clone(next) };
      }
      case 'QueryCommand': return query(input);
      case 'TransactWriteCommand': {
        const staged = new Map(items);
        for (const t of input.TransactItems) {
          if (t.Put) {
            const p = t.Put;
            if (!cond(p.ConditionExpression, staged.get(k(p.Item)), p.ExpressionAttributeValues || {}, p.ExpressionAttributeNames)) throw err('TransactionCanceledException');
            staged.set(k(p.Item), clone(p.Item));
          } else if (t.Update) {
            const u = t.Update;
            const cur = staged.get(k(u.Key));
            if (!cond(u.ConditionExpression, cur, u.ExpressionAttributeValues || {}, u.ExpressionAttributeNames)) throw err('TransactionCanceledException');
            staged.set(k(u.Key), applyUpdate(clone(cur) || { ...u.Key }, u.UpdateExpression, u.ExpressionAttributeValues || {}, u.ExpressionAttributeNames));
          } else throw new Error('fake dynamo: unsupported transact item');
        }
        items.clear();
        for (const [key, val] of staged) items.set(key, val);
        return {};
      }
      default: throw new Error('fake dynamo: unsupported command ' + name);
    }
  }

  return {
    items, log,
    async send(cmd) {
      const name = cmd.constructor.name;
      log.push({ name, input: clone(cmd.input) });
      if (name !== 'TransactWriteCommand' && cmd.input.TableName !== 'test-table') throw new Error('wrong table');
      return exec(name, cmd.input);
    },
  };
}
