export const sharedEndpoints = {
  '/project-catalog': 'projectCatalog',
  '/projects': 'projectCatalog',
  '/sessions': 'sessions',
  '/account/usage': 'usage',
} as const;
export type SharedResource = typeof sharedEndpoints[keyof typeof sharedEndpoints];
export function sharedResource(path:string):SharedResource|undefined {
  return Object.hasOwn(sharedEndpoints,path) ? sharedEndpoints[path as keyof typeof sharedEndpoints] : undefined;
}
