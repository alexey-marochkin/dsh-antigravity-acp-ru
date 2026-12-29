#!/usr/bin/env node
/**
 * Extract the release notes section for a given version (with or without leading `v`)
 * from `docs/changelog.md`. Prints the extracted Markdown to stdout and exits 0.
 * If the version heading is not found, prints nothing and exits 0 so callers can fall
 * back to GitHub's auto-generated release notes.
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function extractReleaseNotes(changelogText, rawVersion) {
  const version = String(rawVersion ?? '')
    .trim()
    .replace(/^v/i, '')
  if (!version) return ''
  const lines = changelogText.split(/\r?\n/)
  const headingPattern = new RegExp(`^##\\s+v?${escapeRegExp(version)}(?:\\s|·|$)`)
  const startIdx = lines.findIndex((line) => headingPattern.test(line))
  if (startIdx === -1) return ''
  let endIdx = lines.length
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i] ?? '')) {
      endIdx = i
      break
    }
  }
  return lines.slice(startIdx, endIdx).join('\n').trim()
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const versionArg = process.argv[2] ?? ''
  const changelogPath = process.argv[3] ? resolve(process.argv[3]) : join(REPO_ROOT, 'docs', 'changelog.md')
  const content = readFileSync(changelogPath, 'utf8')
  const notes = extractReleaseNotes(content, versionArg)
  if (notes) {
    process.stdout.write(`${notes}\n`)
  }
}
