// What Vercel serves for each path under vercel.json, worked out with Vercel's own route compiler
// (@vercel/routing-utils): header routes, then the deployed files, then the rewrites.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { getTransformedRoutes } from '@vercel/routing-utils'

const ROOT = join(import.meta.dirname, '..')
const { routes, error } = getTransformedRoutes(JSON.parse(readFileSync(join(ROOT, 'vercel.json'), 'utf8')))

/** The file a path resolves to (null: 404) and the headers vercel.json adds to the response. */
function serve(path: string): { file: string | null; headers: Record<string, string> } {
  const deployed = (p: string) => p === '/index.html' || existsSync(join(ROOT, 'public', p))
  const headers: Record<string, string> = {}
  for (const route of routes ?? []) {
    if ('handle' in route) {
      if (route.handle === 'filesystem' && deployed(path)) return { file: path, headers }
      continue
    }
    if (!new RegExp(route.src).test(path)) continue
    Object.assign(headers, route.headers)
    if (route.dest) return { file: deployed(route.dest) ? route.dest : null, headers }
    if (!route.continue) break
  }
  return { file: null, headers }
}

const RECORDINGS = readdirSync(join(ROOT, 'public', 'replays')).filter((f) => f.endsWith('.sse'))

test('vercel.json compiles', () => {
  expect(error).toBeNull()
})

// Vercel compresses only "compressible" types (text/plain yes, text/event-stream no:
// https://vercel.com/docs/how-vercel-cdn-works/compression). By extension a .sse file is application/vnd.kodak-descriptor,
// which it sends uncompressed: about 194 KB a recording instead of about 20 KB.
for (const file of RECORDINGS) {
  test(`recording ${file} is served as compressible text`, () => {
    const served = serve(`/replays/${file}`)
    expect(served.file).toBe(`/replays/${file}`)
    expect(served.headers['Content-Type']).toBe('text/plain; charset=utf-8')
  })
}

test('a missing recording is a 404, not the app page served as text', () => {
  // The recording's Content-Type applies to whatever the path returns, and replay.ts knows the app page by text/html.
  expect(serve('/replays/no-such-meeting.sse').file).toBeNull()
})

test('pages still open the app', () => {
  for (const path of ['/under-the-hood', '/anything/else']) {
    expect(serve(path), path).toEqual({ file: '/index.html', headers: {} })
  }
})
