import { displayText } from '../../../shared/explorer/refs.ts'

/** A path whose file name stays visible: the folder gives way first, with an ellipsis, so files in one folder stay apart. */
export default function PathText({ path }: { readonly path: string }) {
  const text = displayText(path), cut = Math.max(text.lastIndexOf('\\'), text.lastIndexOf('/')) + 1
  return <span className="path-text"><bdi className="path-text-folder">{text.slice(0, cut)}</bdi><bdi className="path-text-name">{text.slice(cut)}</bdi></span>
}
