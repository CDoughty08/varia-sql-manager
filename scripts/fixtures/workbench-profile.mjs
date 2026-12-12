import { join } from 'node:path'

/** Pass the user data root to Electron and seed old versions there. Read or change the current stores here. */
export const workbenchProfile = (userData, ...parts) => join(userData, 'WorkbenchProfile-v2', ...parts)
