import current from '../../../release-notes/0.13.2.json'
import v0131 from '../../../release-notes/0.13.1.json'
import v0130 from '../../../release-notes/0.13.0.json'
import v0120 from '../../../release-notes/0.12.0.json'
import v0112 from '../../../release-notes/0.11.2.json'
import v0111 from '../../../release-notes/0.11.1.json'
import v0110 from '../../../release-notes/0.11.0.json'
import v0101 from '../../../release-notes/0.10.1.json'
import v0100 from '../../../release-notes/0.10.0.json'
import v091 from '../../../release-notes/0.9.1.json'
import v090 from '../../../release-notes/0.9.0.json'
import v080 from '../../../release-notes/0.8.0.json'
import previous from '../../../release-notes/0.7.0.json'
import { compareVersions } from '../updates'
import { releaseNotesSchema, type ReleaseNotes } from './schema'

/** Explicit imports keep the published, reviewed records bundled for offline reading. Never include Unreleased. */
export const bundledReleaseNotes: readonly ReleaseNotes[] = [current, v0131, v0130, v0120, v0112, v0111, v0110, v0101, v0100, v091, v090, v080, previous].map(value => releaseNotesSchema.parse(value)).sort((a, b) => compareVersions(b.version, a.version))
export const releaseNotesFor = (version: string | undefined): ReleaseNotes | undefined => bundledReleaseNotes.find(record => record.version === version)
