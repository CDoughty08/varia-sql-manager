// Fail-closed gate for tag releases (.github/workflows/release.yml, docs/release-notes.md, docs/ci.md):
// 1. A stable tag (no '-' prerelease suffix) must point to a commit that is an ancestor of `main` (verified via
//    GitHub's Compare API so `persist-credentials: false` and shallow checkouts work on public and private repos alike).
// 2. Every tag (stable or prerelease) must have a completed, successful GitHub Actions `CI result` check run on the
//    tagged commit (never `Manual CI result`, which manual partial suites report).
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const shaPattern = /^[a-f0-9]{40}$/i
const repoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/** True when a tag carries a semver prerelease suffix (for example v0.10.0-beta.1). */
export const isPrerelease = tag => typeof tag === 'string' && tag.includes('-')

/** Parses `gh api repos/<owner>/<repo>/compare/<sha>...main` JSON and returns its `status` string. */
export function parseCompareStatus(stdout) {
  let parsed
  try { parsed = JSON.parse(String(stdout ?? '').replace(/^\uFEFF/, '')) } catch {
    throw new Error('GitHub compare API returned invalid JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.status !== 'string' || !parsed.status) {
    const detail = typeof parsed?.message === 'string' ? `: ${parsed.message}` : ''
    throw new Error(`GitHub compare API returned an unexpected payload${detail}.`)
  }
  return parsed.status
}

/** True when `compare/<sha>...main` reports `main` is ahead of or identical to `<sha>` (so `<sha>` is an ancestor of `main`). */
export const isAncestorCompareStatus = status => status === 'ahead' || status === 'identical'

/** Parses `gh api ... --paginate --slurp` (or single-page) check-runs JSON; throws on malformed or error payloads. */
export function parseCheckRuns(stdout) {
  let parsed
  try { parsed = JSON.parse(String(stdout ?? '').replace(/^\uFEFF/, '')) } catch {
    throw new Error('GitHub check-runs API returned invalid JSON.')
  }
  const pages = Array.isArray(parsed) ? parsed : [parsed]
  if (pages.length === 0) throw new Error('GitHub check-runs API returned an empty response.')
  const runs = []
  for (const page of pages) {
    if (!page || typeof page !== 'object' || !Array.isArray(page.check_runs)) {
      const detail = typeof page?.message === 'string' ? `: ${page.message}` : ''
      throw new Error(`GitHub check-runs API returned an unexpected payload${detail}.`)
    }
    runs.push(...page.check_runs)
  }
  return runs
}

/** True when at least one GitHub Actions `CI result` check run completed with conclusion `success`. */
export function hasPassingCiResult(checkRuns) {
  return checkRuns.some(run =>
    run && typeof run === 'object'
    && run.name === 'CI result'
    && run.status === 'completed'
    && run.conclusion === 'success'
    && run.app?.slug === 'github-actions'
  )
}

const defaultGh = args => execFileSync('gh', args, { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 })

/** Verifies `main` ancestry (for stable tags) and a passing `CI result` check run (for all tags). Throws on any failure. */
export function verifyReleaseGate({ tag, sha, repo, execGh = defaultGh } = {}) {
  if (typeof tag !== 'string' || !tag.trim()) throw new Error('RELEASE_TAG is required.')
  if (typeof sha !== 'string' || !shaPattern.test(sha)) throw new Error(`GITHUB_SHA must be a 40-character commit SHA (got ${JSON.stringify(sha)}).`)
  if (typeof repo !== 'string' || !repoPattern.test(repo)) throw new Error(`GH_REPO must be owner/repo (got ${JSON.stringify(repo)}).`)

  if (!isPrerelease(tag)) {
    let compareStdout
    try {
      compareStdout = execGh(['api', `repos/${repo}/compare/${sha}...main`])
    } catch (error) {
      throw new Error(`Could not compare ${sha} with main for stable tag ${tag}: ${error instanceof Error ? error.message : String(error)}`)
    }
    const status = parseCompareStatus(compareStdout)
    if (!isAncestorCompareStatus(status)) {
      throw new Error(`Stable release tag ${tag} (${sha}) is not an ancestor of main (compare status: ${status}).`)
    }
  }

  let stdout
  try {
    stdout = execGh(['api', `repos/${repo}/commits/${sha}/check-runs?per_page=100`, '--paginate', '--slurp'])
  } catch (error) {
    throw new Error(`Could not query GitHub check runs for ${sha}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const runs = parseCheckRuns(stdout)
  if (!hasPassingCiResult(runs)) {
    const matching = runs.filter(run => run?.name === 'CI result' && run.app?.slug === 'github-actions')
    const manual = runs.some(run => run?.name === 'Manual CI result')
    const seen = matching.length
      ? matching.map(run => `${run.status}/${run.conclusion ?? 'none'}`).join(', ')
      : manual ? 'only Manual CI result (excluded)' : 'none'
    throw new Error(`Refusing to publish ${tag} (${sha}): no completed successful GitHub Actions "CI result" check run found (seen: ${seen}).`)
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    verifyReleaseGate({
      tag: process.env.RELEASE_TAG,
      sha: process.env.GITHUB_SHA,
      repo: process.env.GH_REPO
    })
    console.log(`Release gate passed for ${process.env.RELEASE_TAG} (${process.env.GITHUB_SHA}).`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(process.env.GITHUB_ACTIONS ? `::error::${message}` : `error: ${message}`)
    process.exitCode = 1
  }
}
