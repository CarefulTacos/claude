#!/usr/bin/env node
// CDK app entry: `npx cdk synth` / `npx cdk deploy --all` (from wangjai/infra, after `npm run build:web` in wangjai/).
import { App } from 'aws-cdk-lib';
import { buildApp } from '../lib/build-app.js';

buildApp(new App());
