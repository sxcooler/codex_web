export type AgentUsageWindow={
  remainingPercent?:number;
  remaining?:{value:number;unit:string};
  durationMinutes?:number;
  resetsAt?:number;
};

export type AgentUsageReason='unsupported'|'requires-detail'|'not-installed'|'unsupported-version'|'unrecognized-output'|
  'no-matching-group'|'identity-unverified'|'read-failed'|'not-logged-in'|'network-failed'|'expired'|'busy';

export type AgentUsageRequest={passive:boolean;authorizedContext:string;freshAfter?:number};

export type AgentUsageGroup={id:string;label:string;shortLabel?:string;windows:AgentUsageWindow[];expectedWindows?:number};

export type AgentUsageReading={
  status:'ready'|'unavailable';
  source?:'antigravity-cli'|'adapter-native';
  scope?:'account'|'read'|'view';
  accountKey?:string;
  group?:AgentUsageGroup;
  groups?:AgentUsageGroup[];
  readAt?:number;
  expiresAt?:number;
  reason?:AgentUsageReason;
};

export type AgentUsage=AgentUsageReading&{agentId:string;model?:string};
