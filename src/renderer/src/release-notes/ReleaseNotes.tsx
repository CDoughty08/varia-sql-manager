import { bundledReleaseNotes, releaseNotesFor } from '../../../shared/releases/catalog'
import { compareVersions } from '../../../shared/updates'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import DocumentFrame, { type FrameSection } from '../kit/DocumentFrame'
import EmptyState from '../kit/EmptyState'
import { initialFrameState } from '../kit/document-frame'
import { releaseSections } from './ReleaseNotesService'
import { releaseNoteGroups, type ReleaseNote } from '../../../shared/releases/schema'

/** Builds newest-first release options from bundled notes, inserting any missing extra version in semantic order. */
export function releaseVersionOptions(bundled: readonly string[], ...extras: readonly (string | undefined)[]): string[] {
  const versions = [...bundled]
  for (const extra of extras) {
    if (!extra || versions.includes(extra)) continue
    const index = versions.findIndex(item => compareVersions(extra, item) > 0)
    if (index === -1) versions.push(extra)
    else versions.splice(index, 0, extra)
  }
  return versions
}

/** A change's heading sits one level below its area's, or directly under the category when it has no area. */
function Note({ change, level }: { readonly change: ReleaseNote; readonly level: 3 | 4 }) {
  const Heading = level === 3 ? 'h3' : 'h4'
  return <section className="release-note"><Heading>{change.title}</Heading><p>{change.text}</p></section>
}

export default function ReleaseNotes({ documentId }: { readonly documentId: string }) {
  const { releaseNotes, updates, commands } = useWorkbench()
  const { version: requestedVersion, frame } = useServiceSnapshot(releaseNotes), update = useServiceSnapshot(updates)
  const version = requestedVersion ?? (update.currentVersion || undefined)
  const record = releaseNotesFor(version), installed = update.currentVersion
  const sections: FrameSection[] = releaseSections(version).map(section => ({ ...section, content: <div className="release-note-list">
    {releaseNoteGroups(record?.changes.filter(change => change.category === section.id) ?? []).map(group => group.area
      ? <section key={group.area} className="release-note-area" aria-label={group.area}><h3 className="release-note-area-title">{group.area}</h3>{group.changes.map(change => <Note key={change.title} change={change} level={4} />)}</section>
      : group.changes.map(change => <Note key={change.title} change={change} level={3} />))}
  </div> }))
  const options = releaseVersionOptions(bundledReleaseNotes.map(note => note.version), version, installed)
  const installedNotes = installed && releaseNotesFor(installed)
  return <DocumentFrame key={version ?? 'unavailable'} id={documentId} title="Release Notes" subtitle={version ? `Version ${version}` : 'Version unavailable'}
    attributes={{ 'data-release-notes': documentId }}
    tools={<label className="release-note-picker">Release<select data-release-version aria-label="Release Version" value={version ?? ''} onChange={event => releaseNotes.select(event.target.value)}>
      {!version && <option value="">Choose a release</option>}
      {options.map(option => <option key={option} value={option}>{option}{option === installed ? ' — installed' : ''}{releaseNotesFor(option) ? '' : ' — notes unavailable'}</option>)}
    </select></label>}
    verbs={[{ command: 'help.openDownloads', label: 'Release Downloads', icon: 'link-external' }]}
    facts={record ? [{ label: 'Released', value: record.releasedOn }, { label: 'Reading', value: version === installed ? 'Installed version' : 'Release history' }] : []}
    banner={record && <div className="release-note-intro"><p>{record.summary}</p>{!update.enabled && installed && <p className="release-note-build">Development build: these notes describe the published release. Changes made since that release are not included.</p>}</div>}
    sections={record ? sections : undefined} frame={frame.section ? frame : initialFrameState(sections)} onFrame={next => releaseNotes.setFrame(next)}>
    {!record && <EmptyState icon="info" title={version ? `Notes for ${version} are not bundled with this copy` : 'Version information unavailable'}
      detail="You can read bundled releases offline. Missing notes do not affect checking for, downloading or installing an update."
      actions={[
        ...installedNotes ? [{ label: `Read installed version ${installed}`, run: () => releaseNotes.select(installed) }] : [],
        { label: 'Open Release Downloads', run: () => { void commands.execute('help.openDownloads', undefined, 'toolbar') } }
      ]} />}
  </DocumentFrame>
}
