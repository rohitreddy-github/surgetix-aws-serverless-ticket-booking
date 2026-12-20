import { RemovalPolicy } from 'aws-cdk-lib';
import type { SurgeTixConfig } from './config';

export const isProd = (config: SurgeTixConfig): boolean => config.stage === 'prod';

/** dev: everything is destroyable (cost safety, spec §3.3). prod: keep data. */
export const removalPolicyFor = (config: SurgeTixConfig): RemovalPolicy =>
  isProd(config) ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
