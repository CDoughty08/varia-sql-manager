import { PackageLinkLock } from '../../src/renderer/src/ssis-studio/services/package-link-lock'

/** The studio's lock on packages in which a script is being linked, for a studio or a service host that is only partly there. */
export const packageLinks = (say: (notice: string) => void = () => {}): PackageLinkLock => new PackageLinkLock(say, (_packageId, link) => link())
