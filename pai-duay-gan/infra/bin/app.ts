#!/usr/bin/env node
// CDK app entry: `npx cdk synth` / `npx cdk deploy --all` (from pai-duay-gan/infra, after `npm run build:web` in pai-duay-gan/).
import { App } from 'aws-cdk-lib';
import { buildApp } from '../lib/build-app.js';

buildApp(new App());
