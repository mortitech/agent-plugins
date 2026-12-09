import type { ClientModule, JsonValue } from 'claude-code'

import { aim, FILL, isAtRest, spring, step } from './motion'
import type { Spring } from './motion'
import { COLORS, ROUND, sessionBody, square } from './rows'
import { cacheRow } from './view'
import type { GaugeRow, SessionProps } from './view'

// The Session gauges on the desktop: thin rounded bars that spring to each new reading, with the cache bar draining
// by itself between the plugin's redraws and its figures following.
type S = { bars: Record<string, Spring>; anchor: { now: number; wall: number }; cache: SessionProps['cache']; seen: string; stop?: () => void }

// A reading that moves a bar further than this springs there; a smaller one, as the drain, is drawn as it is.
const JUMP = 0.03
// The cache bar's steps: about a pixel of a wide pane.
const STEPS = 400
// A bar's height in pixels, as the app's own usage bars; the renewal tick spans 2.5 bars, centred on it.
const BAR = 4
const TICK = '250%'

const clamp = (share: number) => Math.min(1, Math.max(0, share))
// The plugin's clock now: its time at the last redraw and what has passed since.
const nowOf = (s: S) => s.anchor.now + (Date.now() - s.anchor.wall)
const cacheNow = (s: S) => (s.cache === null ? undefined : cacheRow(s.cache.figures, nowOf(s), s.cache.renewal))
// What the cache row shows, so a tick redraws only when that changed.
const shown = (r?: GaugeRow) => (r === undefined ? '' : `${r.figure}|${r.detail}|${r.tone}|${Math.round(r.share * STEPS)}`)

const Gauges: ClientModule<JsonValue, S> = (raw, surface) => {
  const { Box } = surface.elements
  const props = raw as unknown as SessionProps
  let s = surface.state
  if (s === undefined) {
    s = { bars: {}, anchor: { now: props.now, wall: Date.now() }, cache: props.cache, seen: '' }
    // Each second the cache bar drains; nothing is drawn again unless what it shows changed, or while nobody looks.
    surface.every(1000, () => {
      const st = surface.state
      if (st !== undefined && surface.isWindowFocused && shown(cacheNow(st)) !== st.seen) surface.setState({ ...st })
    })
    surface.setState(s)
  }
  if (props.now !== s.anchor.now) s.anchor = { now: props.now, wall: Date.now() }
  s.cache = props.cache
  const cache = cacheNow(s)
  s.seen = shown(cache)
  const rows = [...(cache === undefined ? [] : [cache]), ...props.rows]

  // motion: progress-bar. Each bar springs to its reading; a change smaller than JUMP is drawn as it is, and so is
  // every change under reduced motion. A new reading mid-move sends the spring on from where it is.
  for (const r of rows) {
    const b = s.bars[r.key]
    if (b === undefined || surface.isMotionReduced) s.bars[r.key] = spring(r.share)
    else if (Math.abs(r.share - b.to) > JUMP) aim(b, r.share, FILL)
    else if (isAtRest(b)) b.x = b.to = r.share
    else b.to = r.share
  }
  // A frame timer runs only while a bar moves.
  if (s.stop === undefined && Object.values(s.bars).some(b => !isAtRest(b)))
    s.stop = surface.every(16, () => {
      const st = surface.state
      if (st === undefined) return
      const isMoving = Object.values(st.bars)
        .map(b => step(b, 16))
        .some(Boolean)
      if (!isMoving) {
        st.stop?.()
        st.stop = undefined
      }
      surface.setState({ ...st })
    })

  // A share of the pane's width: in cells, part cells too, once the region is laid out (the bars span it); before,
  // in whole percent, all a width in percent takes.
  const across = (share: number) => (surface.columns > 0 ? clamp(share) * surface.columns : `${Math.round(clamp(share) * 100)}%`)
  return sessionBody(surface.elements, rows, props.wakes, {
    shareOf: r => s.bars[r.key]?.x ?? r.share,
    // A thin rounded bar the width of the pane, exactly BAR px tall on every row (the track's 1 px border round a
    // `square`), near the top of its row so the row's rest parts it from the next figure; the cache bar's tick, 2 px
    // wide and centred on the bar, marks where keep warm renews it.
    bar: (r, share) => (
      <Box height={1} flexDirection="column">
        <Box height="20%" />
        <Box position="relative" flexDirection="column">
          <Box {...ROUND} borderColor={COLORS.track} backgroundColor={COLORS.track}>
            {square(Box, BAR - 2, COLORS.clear)}
          </Box>
          {share > 0.004 && (
            <Box
              key={`fill:${r.key}`}
              {...ROUND}
              position="absolute"
              top={0}
              left={0}
              width={across(share)}
              height="100%"
              borderColor={r.tone === 'error' ? COLORS.full : r.tone}
              backgroundColor={r.tone === 'error' ? COLORS.full : r.tone}
            />
          )}
          {r.tick !== undefined && (
            <Box position="absolute" top={0} left={0} width={across(r.tick)} height="100%" flexDirection="row" justifyContent="flex-end" alignItems="center">
              <Box key="renews" {...ROUND} flexShrink={0} height={TICK} borderColor="text" backgroundColor="text" />
            </Box>
          )}
        </Box>
      </Box>
    ),
    rule: () => (
      <Box height={1} flexDirection="column" justifyContent="center">
        <Box width="100%" height="8%" backgroundColor={COLORS.rule} />
      </Box>
    ),
  })
}
export default Gauges
