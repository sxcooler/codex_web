export type LastTaskSettings = {
  revision: number;
  lastUsed: { model: string; effort: string | null } | null;
};

export function isLastTaskSettings(value: unknown): value is LastTaskSettings {
  if (!value || typeof value !== 'object' || !('revision' in value) || !('lastUsed' in value)) return false;
  const {revision, lastUsed} = value;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return false;
  if (lastUsed === null) return revision === 0;
  return revision > 0 && typeof lastUsed === 'object' &&
    'model' in lastUsed && typeof lastUsed.model === 'string' && lastUsed.model.trim().length > 0 &&
    'effort' in lastUsed && (lastUsed.effort === null || (typeof lastUsed.effort === 'string' && lastUsed.effort.trim().length > 0));
}
