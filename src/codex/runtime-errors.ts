// These codes originate before the native RPC is dispatched.
export const runtimeAdmissionErrors=new Set([
  'RUNTIME_EXIT_UNCONFIRMED','RUNTIME_CLEANUP_PENDING','RUNTIME_UPDATING',
]);
export const modelReadBlockers=new Set([
  ...runtimeAdmissionErrors,'RUNTIME_BACKGROUND_DEFERRED','RUNTIME_MODEL_CONTEXT_CHANGED',
]);
export const turnNotStartedErrors=new Set([
  ...runtimeAdmissionErrors,'RUNTIME_TURN_REJECTED','RUNTIME_INVALID_MODEL','RUNTIME_INVALID_EFFORT',
  'RUNTIME_MODEL_INPUT_UNSUPPORTED','RUNTIME_MODEL_UNVERIFIED','RUNTIME_MODEL_PROVIDER_RESTART',
  'SHARED_STATE_UNAVAILABLE',
]);
