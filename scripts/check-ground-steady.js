// Run: node scripts/check-ground-steady.js <all-pets.json> [--pets Crab:1,Cat:2] [--max 40]
//
// Checks that the ground band and the body rows next to it do not flicker
// between a pet's idle frames, on every awake entry of all-pets.json (see
// scripts/all-pets.js). Each frame is drawn as the image mode does (rgbaOf),
// which moves it to the pet's one steady height. The frame's bob is the shift
// that best lays its raw body over the drawn one, away from the ground.
//
// The pet's floor is the highest ground line any of its raw frames shows (a
// frame whose feet cover the band's top row reads one row lower). Near it (the
// floor row and the rows within 2 of it) each pixel of each frame gets the
// color the bob explains: the raw body pixel moved there, else what the raw
// frame has there, else ground or backdrop where the body moved away.
// A pet fails when two frames expect the same color at a pixel there but draw
// different ones: body in one frame, ground in another, beyond the bob.
// Prints each failing pet (species, stage, gleam, the two frames, the pixels)
// and a summary; exits 1 when anything failed.
import { readFileSync } from 'node:fs'
import { __state, resetPortraitState, rgbaOf, setRenderEnv, bodyMask, measure, groundOf } from '../plugin/claude/hooks/register.js'

const args = process.argv.slice(2)
const opt = (name, def) => {
  const i = args.indexOf('--' + name)
  return i >= 0 ? args[i + 1] : def
}
const src = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')))
if (!src) {
  console.log('usage: node scripts/check-ground-steady.js <all-pets.json> [--pets Crab:1] [--max 40]')
  process.exit(1)
}
const want = opt('pets', '').split(',').filter(Boolean)
const maxShown = Number(opt('max', '40'))

const never = () => 0.99

function setup(portrait) {
  resetPortraitState()
  __state({ hour: null, day: null, rand: null })
  // 11:00 on a Wednesday wears nothing, and no idle gag rolls by chance.
  __state({ portrait, hour: 11, day: 3, rand: never, failRun: 0, gagsOn: true, tick: 1 })
}

// The frame as the image mode draws it, as 16x18 RGB.
function drawn(frame) {
  const rgba = Buffer.from(rgbaOf(frame), 'base64')
  const rgb = Buffer.alloc(16 * 18 * 3)
  for (let i = 0; i < 16 * 18; i++) rgba.copy(rgb, i * 3, i * 4, i * 4 + 3)
  return rgb
}

const px = (buf, x, y) => {
  const i = (y * 16 + x) * 3
  return (buf[i] << 16) | (buf[i + 1] << 8) | buf[i + 2]
}

// The pet's ground: the most common ground color of its frames, and the
// highest floor of the frames with that color.
function petGround(raws) {
  const tally = new Map()
  for (const raw of raws) {
    const g = groundOf(raw)
    if (!g.c) continue
    const k = (g.c[0] << 16) | (g.c[1] << 8) | g.c[2]
    const t = tally.get(k) || { n: 0, floor: 18 }
    t.n++
    t.floor = Math.min(t.floor, g.floor)
    tally.set(k, t)
  }
  let c = null
  let best = null
  for (const [k, t] of tally) if (!best || t.n > best.n) [c, best] = [k, t]
  return best ? { floor: best.floor, c } : { floor: 18, c: null }
}

// Rows the drawn frame stands lower than the raw one (negative: higher), by
// the most raw body pixels found again, above the rows checked.
function shiftOf(raw, mask, out, floor) {
  let best = 0
  let most = -1
  for (const s of [0, 1, -1, 2, -2]) {
    let n = 0
    for (let id = 0; id < 16 * 18; id++) {
      if (!mask[id]) continue
      const x = id & 15
      const y = (id >> 4) + s
      if (y < 0 || y >= floor - 2) continue
      if (px(out, x, y) === px(raw, x, id >> 4)) n++
    }
    if (n > most) {
      most = n
      best = s
    }
  }
  return best
}

// The color the bob explains at x, y of a frame shifted s rows down.
function expected(raw, mask, s, x, y, ground, bg) {
  const sy = y - s
  if (sy >= 0 && sy < 18 && mask[sy * 16 + x]) return px(raw, x, sy)
  if (!mask[y * 16 + x]) return px(raw, x, y)
  return y >= ground.floor && ground.c !== null ? ground.c : bg
}

const data = JSON.parse(readFileSync(src, 'utf8'))
const entries = (Array.isArray(data) ? data : [{ species: data.species, stage: data.stage, gleam: data.gleam, status: 'awake', payload: data }])
  .filter((e) => (e.status || 'awake') === 'awake')
  .filter((e) => !want.length || want.includes(e.species + ':' + e.stage))

setRenderEnv({ override: 'image' })
const fails = []
let frames = 0
let pixels = 0
for (const e of entries) {
  const uniq = [...new Set(e.payload.frames)]
  const portrait = { ...e.payload, status: 'awake' }
  setup(portrait)
  const raws = uniq.map((f) => Buffer.from(f, 'base64'))
  const ground = petGround(raws)
  const lo = Math.max(0, ground.floor - 2)
  const hi = Math.min(17, ground.floor + 2)
  const shown = uniq.map((f, i) => {
    const raw = raws[i]
    const bg = measure(raw).bg
    const bgc = (bg[0] << 16) | (bg[1] << 8) | bg[2]
    const mask = bodyMask(raw, ground.floor, bg)
    const out = drawn(f)
    const s = shiftOf(raw, mask, out, ground.floor)
    return { raw, mask, out, s, bgc }
  })
  frames += uniq.length
  // The first pair of frames that disagree, and every pixel where some pair does.
  let first = null
  const bad = new Set()
  for (let y = lo; y <= hi; y++) {
    for (let x = 0; x < 16; x++) {
      pixels++
      // Frames grouped by the color they should show here; one drawn color each.
      const groups = new Map()
      shown.forEach((f, i) => {
        const want = expected(f.raw, f.mask, f.s, x, y, ground, f.bgc)
        const got = px(f.out, x, y)
        const g = groups.get(want)
        if (!g) groups.set(want, { got, i })
        else if (g.got !== got) {
          bad.add(`${x},${y}`)
          if (!first) first = { a: g.i, b: i, x, y, ga: g.got, gb: got }
        }
      })
    }
  }
  if (!first) continue
  const hex = (c) => '#' + c.toString(16).padStart(6, '0')
  const at = (i) => e.payload.frames.indexOf(uniq[i])
  fails.push(
    `${e.species} stage ${e.stage} gleam=${!!e.gleam} floor ${ground.floor}: frames ${at(first.a)} and ${at(first.b)} differ at ${first.x},${first.y} ` +
      `(${hex(first.ga)} vs ${hex(first.gb)}, ground ${ground.c === null ? 'none' : hex(ground.c)}); ${bad.size} pixels flicker on rows ${lo}-${hi}`,
  )
}
setRenderEnv({})

for (const f of fails.slice(0, maxShown)) console.log(f)
if (fails.length > maxShown) console.log(`... ${fails.length - maxShown} more`)
console.log(`checked ${frames} idle frames (${pixels} pixels near the floor) on ${entries.length} awake entries: ${fails.length} pets flicker`)
process.exit(fails.length ? 1 : 0)
