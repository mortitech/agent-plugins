import type { BoxProps, ElementConstructor, RenderChildren, TextProps } from 'claude-code'

import { filled } from './view'
import type { GaugeRow, WakeRow } from './view'

// The Session section's colours, as theme names that follow light and dark: the app's accent fill (its own switches'
// blue when on), the strong border for bar and switch tracks, and the plain border for rules. `full` fills a bar near
// its limit with the app's own strong red: the desktop draws the `error` theme name as a pale pink.
// `clear` paints nothing. The desktop reads a colour as a theme key, an ANSI name, hex, rgb() or hsl(); a border in any
// other colour, `transparent` included, takes the text colour.
export const COLORS = { on: 'rate_limit_fill', track: 'promptBorder', rule: 'promptBorderShimmer', full: '#DC3C3D', clear: '#00000000' } as const
// A bordered Box is how the desktop rounds a shape (a pill on anything thinner than about 24 px); it also pads one,
// so every rounded shape here sets its padding to 0 and keeps the size it is given.
export const ROUND = { borderStyle: 'round', padding: 0 } as const

// An exact `px` square (an even number) in one colour. The desktop sizes boxes in text columns and lines, which land on
// fractions of a pixel and round differently row by row, but draws every border exactly 1 px wide: so empty bordered
// boxes nested `px / 2` deep add up to the same square everywhere.
export function square(Box: ElementConstructor<BoxProps>, px: number, color: string) {
  const level = (inner?: RenderChildren) => (
    <Box {...ROUND} flexShrink={0} alignSelf="flex-start" borderColor={color} backgroundColor={color}>
      {inner}
    </Box>
  )
  let box = level()
  for (let i = 1; i < px / 2; i++) box = level(box)
  return box
}

// A bar in block glyphs, where no drawing is: the filled part in its colour, the rest the same glyph dim. One glyph for
// both, as a Mac font draws ▱ taller than ▰; one colour for both would hide how far the bar is.
export function glyphBar(Text: ElementConstructor<TextProps>, share: number, width: number, color: TextProps['color'], tick?: number) {
  const n = filled(share, width)
  const tickCell = tick === undefined ? width : Math.min(width - 1, Math.floor(tick * width))
  const filledBefore = Math.min(n, tickCell)
  const after = Math.min(width, tickCell + 1)
  const filledAfter = Math.max(0, n - after)
  const dimAfter = width - Math.max(n, after)
  return (
    <Text wrap="clip" maxLines={1}>
      <Text color={color}>{'▰'.repeat(filledBefore)}</Text>
      <Text dimColor>{'▰'.repeat(tickCell - filledBefore)}</Text>
      {tick !== undefined && <Text>┃</Text>}
      {filledAfter > 0 && <Text color={color}>{'▰'.repeat(filledAfter)}</Text>}
      {dimAfter > 0 && <Text dimColor>{'▰'.repeat(dimAfter)}</Text>}
    </Text>
  )
}

// The elements the Session section is drawn with: the desktop's live module and every other surface share them.
export type Els = { Box: ElementConstructor<BoxProps>; Text: ElementConstructor<TextProps> }
// How one surface draws a figure's bar and the rules between groups; `shareOf` is where a bar stands now (the desktop
// springs it), and a percentage figure counts along with it.
export type Draw = { bar: (row: GaugeRow, share: number) => RenderChildren; rule: () => RenderChildren; shareOf: (row: GaugeRow) => number }

// In the layout of the app's own panel: a rule under the setting, then each figure as a line (name and value left,
// details right) over its bar, then a rule and the wakes.
export function sessionBody({ Box, Text }: Els, rows: GaugeRow[], wakes: WakeRow[], draw: Draw) {
  return (
    <Box flexDirection="column">
      {draw.rule()}
      {rows.map(r => {
        const share = draw.shareOf(r)
        return (
          <Box flexDirection="column">
            <Box flexDirection="row" justifyContent="space-between" gap={2}>
              <Box flexDirection="row" gap={1} flexShrink={0}>
                <Text>{r.label}</Text>
                <Text weight="semibold" tabular>
                  {r.figure ?? `${Math.round(share * 100)}%`}
                </Text>
              </Box>
              <Text dimColor wrap="truncate-end">
                {r.detail}
              </Text>
            </Box>
            {draw.bar(r, share)}
          </Box>
        )
      })}
      {wakes.length > 0 && draw.rule()}
      {wakes.map(w => (
        <Box flexDirection="row" gap={2}>
          <Box flexShrink={0}>
            <Text weight="semibold" tabular>
              {w.when}
            </Text>
          </Box>
          <Text dimColor wrap="truncate-end">
            {w.text}
          </Text>
        </Box>
      ))}
    </Box>
  )
}
