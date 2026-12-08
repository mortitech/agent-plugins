import type { ClientModule, JsonValue } from 'claude-code'

import { aim, LEAD, spring, step, TRAIL } from './motion'
import type { Spring } from './motion'
import { COLORS, ROUND, square } from './rows'

// The Keep warm switch on the desktop, at the app's own switch size: a 36 × 20 px pill track, a round 16 px white
// knob, and the app's blue filling the track behind the knob as it crosses. Sizes are exact pixels (see `square`); the
// knob moves in whole percents of the track, about a third of a pixel. A click, or Return or Space once it has the
// keys, flips it and posts the new value to the hooks module, which keeps it for every session on the computer.
const TRACK = 36
const HEIGHT = 20
const KNOB = 16
const INSET = (HEIGHT - KNOB) / 2
// How far the knob's left edge travels, in pixels.
const SPAN = TRACK - 2 * INSET - KNOB
const WHITE = '#ffffff'
// A flip waits this long for the hooks module's answer before the props it draws with win again.
const PATIENCE = 3000

type S = { isOn: boolean; l: Spring; r: Spring; isDown?: boolean; pending?: { isOn: boolean; at: number }; stop?: () => void }

// A length along the track as a Box width takes it: whole percents only.
const pct = (px: number) => `${Math.round((px / TRACK) * 100)}%`
const edges = (isOn: boolean) => (isOn ? { l: INSET + SPAN, r: TRACK - INSET } : { l: INSET, r: INSET + KNOB })

const Switch: ClientModule<JsonValue, S> = (props, surface) => {
  const { Box } = surface.elements
  const wanted = (props as { isOn?: unknown } | null)?.isOn === true

  // motion: toggle. The edge on the side the knob moves toward leads on the stiff spring and the other follows 30 ms
  // later on the soft one, so the knob stretches toward its new side and its back catches up. Reduced motion: it
  // switches at once. A flip mid-move turns both edges back from where they are.
  const go = (s: S, isOn: boolean) => {
    const to = edges(isOn)
    s.isOn = isOn
    if (surface.isMotionReduced) {
      s.l = spring(to.l)
      s.r = spring(to.r)
      return
    }
    if (isOn) {
      aim(s.r, to.r, LEAD)
      aim(s.l, to.l, TRAIL, TRAIL.delay)
    } else {
      aim(s.l, to.l, LEAD)
      aim(s.r, to.r, TRAIL, TRAIL.delay)
    }
    // A frame timer runs only while the knob moves.
    s.stop ??= surface.every(16, () => {
      const st = surface.state
      if (st === undefined) return
      const isMoving = [step(st.l, 16), step(st.r, 16)].some(Boolean)
      if (!isMoving) {
        st.stop?.()
        st.stop = undefined
      }
      surface.setState({ ...st })
    })
  }
  const flip = () => {
    const s = surface.state
    if (s === undefined) return
    go(s, !s.isOn)
    s.pending = { isOn: s.isOn, at: Date.now() }
    surface.post({ keepWarm: s.isOn })
    surface.setState({ ...s })
  }

  let s = surface.state
  if (s === undefined) {
    const to = edges(wanted)
    s = { isOn: wanted, l: spring(to.l), r: spring(to.r) }
    // A press is a button going down and coming up over the switch.
    surface.onPointer(e => {
      const st = surface.state
      if (st === undefined) return
      if (e.type === 'down' && e.button === 'left') st.isDown = true
      if (e.type !== 'up' || !st.isDown) return
      st.isDown = false
      const isOver = e.x >= 0 && e.y >= 0 && (surface.columns === 0 || (e.x < surface.columns && e.y < surface.rows))
      if (isOver) flip()
    })
    surface.onKey(e => {
      if (e.key === 'return' || e.key === 'space' || e.key === ' ') flip()
    })
    surface.setState(s)
  }
  // Another session, or the hooks module's answer, changes the props; a flip of this one waits for its answer.
  if (s.pending !== undefined && (s.pending.isOn === wanted || Date.now() - s.pending.at > PATIENCE)) s.pending = undefined
  if (s.pending === undefined && wanted !== s.isOn) go(s, wanted)

  const filled = Math.min(1, Math.max(0, (s.l.x - INSET) / SPAN))
  // The track's 1 px border round two invisible squares (18 and 16 px) makes it 36 × 20; over it the blue fill, and a
  // layer that centres the knob (1 px border round a 14 px square) after a spacer as wide as its left edge. The squares
  // paint nothing: a theme whose track colour has an alpha would stack it once per nested box and draw two circles.
  return (
    <Box width="100%" height="100%" flexDirection="row" justifyContent="flex-end" alignItems="center">
      <Box position="relative" flexShrink={0}>
        <Box {...ROUND} flexDirection="row" alignItems="flex-start" borderColor={COLORS.track} backgroundColor={COLORS.track}>
          {square(Box, HEIGHT - 2, 'transparent')}
          {square(Box, TRACK - HEIGHT, 'transparent')}
        </Box>
        {filled > 0.02 && (
          <Box {...ROUND} position="absolute" top={0} left={0} width={pct(filled * TRACK)} height="100%" borderColor={COLORS.on} backgroundColor={COLORS.on} />
        )}
        <Box position="absolute" top={0} left={0} width="100%" height="100%" flexDirection="row" alignItems="center">
          <Box key="knob-at" width={pct(s.l.x)} flexShrink={0} />
          <Box key="knob" {...ROUND} width={pct(s.r.x - s.l.x)} flexShrink={0} borderColor={WHITE} backgroundColor={WHITE}>
            {square(Box, KNOB - 2, WHITE)}
          </Box>
        </Box>
      </Box>
    </Box>
  )
}
export default Switch
