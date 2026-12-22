import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import type { AdkEvent, Feedback, Intake, Ratification } from '../types'
import { ApiError, createSession, deleteDecision, existingUserId, getSession, ratify, runBoard, saveFeedback, userId, type SavedSession } from './api'
import { boardFromState, initialBoard, reduceBoard, type BoardState } from './board'
import { isObject } from './validate'
import { CLIENT_DECISION_MISSING, CLIENT_INCOMPLETE, CLIENT_NETWORK, CLIENT_REPLAY, CLIENT_REPLAY_MISSING } from './errors'
import { loadReplay, ReplayMissingError, ReplayPlayer } from './replay'

/** `saved` reopens a decision this browser already made, from its stored state: it never runs the board again. */
export type RunSource = { mode: 'live'; intake: Intake } | { mode: 'replay'; name: string } | { mode: 'saved'; id: string }
export type Transport = 'connecting' | 'streaming' | 'done'
export type RatifyStatus = 'idle' | 'saving' | 'error'

export const REPLAY_SPEEDS = [1, 2, 4] as const
export type ReplaySpeed = (typeof REPLAY_SPEEDS)[number]

export interface BoardRun {
  board: BoardState
  transport: Transport
  speed: ReplaySpeed
  setSpeed: (speed: ReplaySpeed) => void
  skipToEnd: () => void
  paused: boolean
  togglePause: () => void
  ratification: Ratification | null
  ratifyStatus: RatifyStatus
  ratifyError: string | null
  submitRatification: (action: Ratification['action'], note: string) => Promise<void>
  /** This meeting is saved on the server (a live or reopened decision, once its session exists). */
  stored: boolean
  /** Deletes the saved decision for good. Rejects with the server's error. */
  remove: () => Promise<void>
  /** The owner's "Was this useful?" answer on a saved decision. */
  feedback: Feedback | null
  /** Saves it; rejects with a sentence for the owner. */
  submitFeedback: (useful: boolean, note: string) => Promise<void>
}

/**
 * Leaving the page doesn't always stop a meeting on the server, so a reopened decision without a verdict may still be
 * running. Every model call answers, fails or times out within 120 s (CALL_TIMEOUT in backend/agents/crucible/agent.py),
 * and each of those saves an event: a meeting that has saved nothing for longer than this has stopped.
 */
const STALE_MS = 150_000
/** How often a reopened, still-running meeting is fetched again. */
const WATCH_EVERY_MS = 4_000

// Executor form, not Promise.withResolvers: the site still supports Safari releases before 17.4.
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })

function transportError(error: unknown): AdkEvent {
  if (error instanceof ApiError) return { errorCode: error.code ?? `HTTP_${error.status}`, errorMessage: error.detail ?? error.message }
  return { errorCode: CLIENT_NETWORK, errorMessage: error instanceof Error ? error.message : String(error) }
}

/** A saved decision arrives whole; everything else arrives event by event. */
type BoardAction = AdkEvent | { restore: BoardState }
const boardReducer = (state: BoardState, action: BoardAction) => ('restore' in action ? action.restore : reduceBoard(state, action))

function savedRatification(value: unknown): Ratification | null {
  if (!isObject(value) || (value.action !== 'accept' && value.action !== 'override')) return null
  return { action: value.action, note: typeof value.note === 'string' ? value.note : '', at: typeof value.at === 'string' ? value.at : '' }
}

function savedFeedback(value: unknown): Feedback | null {
  if (!isObject(value) || typeof value.useful !== 'boolean') return null
  return { useful: value.useful, note: typeof value.note === 'string' ? value.note : '', at: typeof value.at === 'string' ? value.at : '' }
}

/**
 * Drives one board meeting from any source into the shared reducer.
 * Mount a fresh instance (React `key`) per meeting. `onSession` hears a live meeting's session id as soon as it
 * exists, so the page URL can point at the decision before the board finishes.
 */
export function useBoardRun(source: RunSource, onSession?: (id: string) => void): BoardRun {
  const [board, dispatch] = useReducer(boardReducer, source, (s) =>
    s.mode === 'live' ? { ...initialBoard, intake: s.intake } : initialBoard,
  )
  const onSessionRef = useRef(onSession)
  onSessionRef.current = onSession
  const [transport, setTransport] = useState<Transport>('connecting')
  const [speed, setSpeedState] = useState<ReplaySpeed>(2)
  const [ratification, setRatification] = useState<Ratification | null>(null)
  const [ratifyStatus, setRatifyStatus] = useState<RatifyStatus>('idle')
  const [ratifyError, setRatifyError] = useState<string | null>(null)
  const [paused, setPaused] = useState(false)
  const pausedRef = useRef(false)
  const player = useRef<ReplayPlayer | null>(null)
  const session = useRef<{ user: string; id: string } | null>(null)
  const [stored, setStored] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const speedRef = useRef(speed)

  useEffect(() => {
    const abort = new AbortController()
    const { signal } = abort

    if (source.mode === 'replay') {
      loadReplay(source.name, signal)
        .then((events) => {
          if (signal.aborted) return
          setTransport('streaming')
          player.current = new ReplayPlayer(events, speedRef.current, dispatch, () => setTransport('done'))
          player.current.start()
        })
        .catch((error: unknown) => {
          if (signal.aborted) return
          dispatch({
            errorCode: error instanceof ReplayMissingError ? CLIENT_REPLAY_MISSING : CLIENT_REPLAY,
            errorMessage: error instanceof Error ? error.message : String(error),
          })
          setTransport('done')
        })
      return () => {
        abort.abort()
        player.current?.stop()
        player.current = null
      }
    }

    if (source.mode === 'saved') {
      const missing: AdkEvent = { errorCode: CLIENT_DECISION_MISSING, errorMessage: `Decision "${source.id}" is not saved in this browser.` }
      // Only the browser that made the decision holds its owner id; anywhere else it is simply not found.
      const user = existingUserId()
      if (!user) {
        dispatch(missing)
        setTransport('done')
        return () => abort.abort()
      }
      /** Shows what the server holds; true once it holds a verdict. */
      const show = ({ state }: SavedSession) => {
        const restored = boardFromState(state)
        dispatch({ restore: restored })
        setRatification(savedRatification(state.ratification))
        setFeedback(savedFeedback(state.feedback))
        return restored.verdict !== null
      }
      getSession(user, source.id, signal)
        .then(async (saved) => {
          if (signal.aborted) return
          session.current = { user, id: source.id }
          setStored(true)
          const finished = show(saved)
          // Unfinished and saved to lately: follow it until the verdict lands or it goes quiet. A clock running behind
          // the server's can't stretch the wait past STALE_MS.
          let seen = saved.updatedAt
          let quietSince = Math.min(Date.now(), seen * 1000)
          if (!finished && Date.now() - quietSince < STALE_MS) {
            setTransport('streaming')
            while (Date.now() - quietSince < STALE_MS) {
              await sleep(WATCH_EVERY_MS, signal)
              // A failed fetch is a quiet interval: the next one tries again.
              const next = await getSession(user, source.id, signal).catch(() => null)
              if (signal.aborted) return
              if (!next || next.updatedAt === seen) continue
              seen = next.updatedAt
              quietSince = Date.now()
              if (show(next)) break
            }
          }
          setTransport('done')
        })
        .catch((error: unknown) => {
          if (signal.aborted) return
          dispatch(error instanceof ApiError && error.status === 404 ? missing : transportError(error))
          setTransport('done')
        })
      return () => abort.abort()
    }

    const intake = source.intake
    void (async () => {
      let sawVerdict = false
      let sawError = false
      try {
        const user = userId()
        const id = await createSession(user, signal)
        // Never start a (quota-spending) run for a meeting that was already torn down.
        if (signal.aborted) return
        session.current = { user, id }
        setStored(true)
        onSessionRef.current?.(id)
        setTransport('streaming')
        for await (const event of runBoard(user, id, intake, signal)) {
          if (signal.aborted) return
          if (event.error || event.errorCode || event.errorMessage) sawError = true
          const output = event.output as { decision?: unknown } | undefined
          if (event.nodeInfo?.path?.includes('chairman') && output?.decision) sawVerdict = true
          dispatch(event)
        }
        if (!sawVerdict && !sawError) {
          dispatch({ errorCode: CLIENT_INCOMPLETE, errorMessage: 'Stream closed before the chairman event.' })
        }
      } catch (error) {
        if (signal.aborted) return
        dispatch(transportError(error))
      } finally {
        if (!signal.aborted) setTransport('done')
      }
    })()
    return () => abort.abort()
    // One meeting per mount: the source is fixed for this instance's lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const setSpeed = useCallback((next: ReplaySpeed) => {
    speedRef.current = next
    setSpeedState(next)
    player.current?.setSpeed(next)
  }, [])

  const skipToEnd = useCallback(() => {
    player.current?.skipToEnd()
    pausedRef.current = false
    setPaused(false)
  }, [])

  const togglePause = useCallback(() => {
    pausedRef.current = !pausedRef.current
    if (pausedRef.current) player.current?.pause()
    else player.current?.resume()
    setPaused(pausedRef.current)
  }, [])

  const submitRatification = useCallback(
    async (action: Ratification['action'], note: string) => {
      const next: Ratification = { action, note: note.trim(), at: new Date().toISOString() }
      if (source.mode === 'replay') {
        setRatification(next)
        return
      }
      if (!session.current) return
      setRatifyStatus('saving')
      setRatifyError(null)
      try {
        await ratify(session.current.user, session.current.id, next)
        setRatification(next)
        setRatifyStatus('idle')
      } catch (error) {
        setRatifyStatus('error')
        setRatifyError(
          error instanceof ApiError
            ? (error.detail ?? `The server didn't save your decision (error ${error.status}). Try again.`)
            : "We couldn't reach the server to save your decision. Check the connection and try again.",
        )
      }
    },
    [source.mode],
  )

  const remove = useCallback(async () => {
    if (!session.current) return
    await deleteDecision(session.current.user, session.current.id)
    session.current = null
    setStored(false)
  }, [])

  const submitFeedback = useCallback(async (useful: boolean, note: string) => {
    if (!session.current) return
    const next = { useful, note: note.trim() }
    try {
      await saveFeedback(session.current.user, session.current.id, next)
    } catch (error) {
      throw new Error(
        error instanceof ApiError
          ? (error.detail ?? `The server didn't save your answer (error ${error.status}). Try again.`)
          : "We couldn't reach the server to save your answer. Check the connection and try again.",
      )
    }
    setFeedback({ ...next, at: new Date().toISOString() })
  }, [])

  return {
    board,
    transport,
    speed,
    setSpeed,
    skipToEnd,
    paused,
    togglePause,
    ratification,
    ratifyStatus,
    ratifyError,
    submitRatification,
    stored,
    remove,
    feedback,
    submitFeedback,
  }
}
