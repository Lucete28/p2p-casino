// 내보내기: 판에 들어와 있는 사람·봇은 이번 판이 끝난 뒤에 나간다 (node test-kick.mjs, mock auth 3100 + 카지노 서버)
import WebSocket from 'ws'
const BASE = process.env.BASE || 'http://127.0.0.1:3100'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const out = []
const check = (name, ok, extra = '') => { const l = `${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`; out.push(l); console.log(l) }
const tag = Date.now().toString(36)
const coins = async u => (await (await fetch(BASE + '/auth/_ledger')).json()).ledger[u] ?? 1000
const total = async cs => (await Promise.all(cs.map(c => coins(c.user)))).reduce((a, x) => a + x, 0)
const BET = ['preflop', 'flop', 'turn', 'river']

// old를 주면 같은 사람이 새 연결로 다시 붙는다 (새로고침)
function client(user, old) {
  const c = old || { user, msgs: [], state: null, seatId: null }
  const ws = c.ws = new WebSocket(BASE.replace('http', 'ws') + '/casino/holdem/ws', { headers: { Cookie: `jmtt_session=${user}; casino_device=DEV_${user}_0000000000` } })
  ws.on('message', raw => {
    const d = JSON.parse(raw); c.msgs.push(d)
    if (d.t === 'state') c.state = d.s
    if (d.t === 'joined') { c.seatId = d.seatId; c.code = d.code }
  })
  c.open = new Promise(r => ws.on('open', r))
  c.send = m => ws.send(JSON.stringify(m))
  c.wait = async (pred, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { const m = c.msgs.find(pred); if (m) return m; await sleep(20) } return null }
  return c
}
const until = async (f, ms = 60000) => { const t = Date.now(); while (Date.now() - t < ms) { const r = f(); if (r) return r; await sleep(15) } return null }
const seat = (c, id) => c.state?.seats.find(p => p.id === id)

// 차례가 오면 체크·콜 (folders에 있는 사람은 폴드). 멈추는 함수를 돌려준다
function play(list, folders = []) {
  let on = true, last = ''
  ;(async () => {
    while (on) {
      for (const c of list) {
        const s = c.state, key = `${s?.handNo}:${s?.turnSeq}`
        if (!s || s.toActId !== c.seatId || key === last || c.ws.readyState !== 1) continue
        last = key
        c.send({ t: 'move', type: folders.includes(c) ? 'fold' : s.currentBet > seat(c, c.seatId).bet ? 'call' : 'check' })
      }
      await sleep(40)
    }
  })()
  return () => { on = false }
}
async function room(names) {
  const cs = names.map(n => client(`u_k${n}${tag}`))
  for (const c of cs) await c.open
  cs[0].send({ t: 'create', public: false })
  await cs[0].wait(m => m.t === 'seated')
  for (const c of cs.slice(1)) { c.send({ t: 'join', code: cs[0].code }); await c.wait(m => m.t === 'seated') }
  return cs
}
// 세 사람이 모두 들어온 판이 막 시작했을 때까지 진행
async function freshHand(cs) {
  const H = cs[0], three = () => H.state?.phase === 'preflop' && H.state.seats.filter(p => p.inHand).length === 3
  if (three()) return
  const stop = play(cs)
  await until(three)
  stop()
  await sleep(120)
}

// 1) 방장과 봇 하나: 판 도중 봇을 빼도 봇이 폴드되지 않고(방장이 팟을 가져가지 못하고) 판이 이어진다
{
  const [H] = await room(['bot'])
  H.send({ t: 'bot' })
  const b = await until(() => BET.includes(H.state?.phase) && H.state.seats.find(p => p.bot && p.inHand && !p.folded))
  const hand = H.state.handNo
  H.send({ t: 'kick', id: b.id })
  H.send({ t: 'kick', id: b.id }) // 두 번 눌러도 같음
  const r = await H.wait(m => m.t === 'kickResult')
  await sleep(250)
  const s = seat(H, b.id)
  check('봇: 판 도중 내보내기 → 강제 폴드 없이 판에 남음', !!s && !s.left && s.last !== '나감' && H.state.handNo === hand,
    `${H.state.phase}, 봇 ${!s ? '없음' : s.left ? '나감' : s.folded ? '폴드' : '판에 있음'}`)
  check('봇: "이번 판이 끝나면" 안내와 표시', /이번 판이 끝나면/.test(r?.msg || '') && !!H.state.leavingSeats?.includes(b.id), r?.msg)
  const stop = play([H])
  await until(() => H.state.handNo === hand && H.state.phase === 'showdown')
  check('봇: 결과가 보이는 동안은 자리에 있음', !!seat(H, b.id) && !seat(H, b.id).left)
  check('봇: 결과를 보여 준 뒤 나가고 새 봇이 들어오지 않음', !!(await until(() => !seat(H, b.id), 12000)) && !H.state.seats.some(p => p.bot))
  stop()
  // 아직 판에 들어와 있지 않은 봇은 바로
  await sleep(1800)
  H.send({ t: 'bot' })
  const nb = await until(() => H.state.seats.find(p => p.bot && !p.inHand), 1000)
  if (nb) H.send({ t: 'kick', id: nb.id })
  check('봇: 판에 들어와 있지 않으면 바로 나감', !!nb && !!(await until(() => !seat(H, nb.id), 800)))
  H.send({ t: 'leave' }); await sleep(300); H.ws.close()
}

// 2) 사람 셋: 판에 남은 사람도 폴드한 사람도 판이 끝난 뒤에. 새로고침해도 그 판은 이어서. 코인 합은 그대로
{
  const cs = await room(['h', 'p', 'q']), [H, P, Q] = cs
  await freshHand(cs)
  const hand = H.state.handNo
  P.send({ t: 'kick', id: Q.seatId })
  check('방장이 아니면 내보내지 못함', /방장만/.test((await P.wait(m => m.t === 'kickResult'))?.msg || ''))
  H.send({ t: 'kick', id: P.seatId })
  await H.wait(m => m.t === 'kickResult')
  await sleep(150)
  check('사람: 판에 남아 있으면 그대로 있음', !!seat(H, P.seatId) && !seat(H, P.seatId).left && !P.msgs.some(m => m.t === 'kicked'))

  // 나갈 사람이 새로고침
  P.ws.close(); await sleep(200); P.msgs = []
  client(P.user, P); await P.open
  P.send({ t: 'join', code: H.code })
  const back = await P.wait(m => m.t === 'joined' || (m.t === 'toast' && /내보내졌/.test(m.msg)), 3000)
  check('사람: 새로고침해도 그 판으로 돌아와 내 카드를 받음', back?.t === 'joined' && !!(await P.wait(m => m.t === 'hole', 1500)), back?.msg || back?.t)

  // Q가 폴드할 때까지 진행하고 멈춘 뒤, 폴드한 Q를 내보냄
  let stop = play(cs, [Q])
  await until(() => H.state.handNo !== hand || seat(H, Q.seatId)?.folded || !BET.includes(H.state.phase), 15000)
  stop()
  const mid = H.state.handNo === hand && BET.includes(H.state.phase) && !!seat(H, Q.seatId)?.folded
  H.msgs.length = 0
  H.send({ t: 'kick', id: Q.seatId })
  const kr = await H.wait(m => m.t === 'kickResult')
  await sleep(150)
  check('사람: 폴드했어도 판이 끝날 때까지 자리에 있음', mid && BET.includes(H.state.phase) && /이번 판이 끝나면/.test(kr?.msg || '') && !!seat(H, Q.seatId) && !seat(H, Q.seatId).left && !Q.msgs.some(m => m.t === 'kicked'),
    `${mid ? '폴드한 뒤' : '폴드한 순간을 놓침'}, ${H.state.phase}, ${kr?.msg}`)

  stop = play(cs)
  const pOut = await P.wait(m => m.t === 'kicked', 20000), qOut = await Q.wait(m => m.t === 'kicked', 20000)
  stop()
  await sleep(200)
  check('사람: 판이 끝나면 둘 다 나가고 정산', !!pOut && !!qOut && P.msgs.some(m => m.t === 'cashout') && Q.msgs.some(m => m.t === 'cashout'))
  P.msgs.length = 0
  P.send({ t: 'join', code: H.code })
  const again = await P.wait(m => m.t === 'toast' || m.t === 'joined', 2000)
  check('사람: 나간 뒤에는 다시 들어오지 못함', /내보내졌/.test(again?.msg || ''), again?.msg || again?.t)
  H.send({ t: 'leave' }); await sleep(1200)
  const after = await total(cs)
  check('코인 합은 그대로', after === 3000, `3000 → ${after}`)
  for (const c of cs) c.ws.close()
}

// 3) 나가기로 한 사람이 판 도중 스스로 일어나면: 다시 앉지 못하고, 판이 끝나면 방에서도 나감
{
  const cs = await room(['x', 'y', 'z']), [H, P, Q] = cs
  await freshHand(cs)
  H.send({ t: 'kick', id: P.seatId })
  await H.wait(m => m.t === 'kickResult')
  P.send({ t: 'stand' })
  await P.wait(m => m.t === 'cashout')
  P.msgs.length = 0
  P.send({ t: 'sit' }); await sleep(600)
  check('스스로 일어난 뒤 다시 앉지 못함', !P.msgs.some(m => m.t === 'seated'))
  const stop = play([H, Q])
  check('판이 끝나면 방에서도 나감', !!(await P.wait(m => m.t === 'kicked', 30000)))
  stop()
  for (const c of cs) c.send({ t: 'leave' })
  await sleep(1200)
  const after = await total(cs)
  check('코인 합은 그대로 (스스로 일어난 경우)', after === 3000, `3000 → ${after}`)
  for (const c of cs) c.ws.close()
}
process.exit(out.some(l => l.startsWith('FAIL')) ? 1 : 0)
