// ESM entry of @scalemax/ide-sdk; the implementation is the CommonJS entry (index.cjs).
import sdk from './index.cjs';

export const { query, findApp, appCandidates, headlessArgs, ScaleMaxIdeError } = sdk;
export default sdk;
