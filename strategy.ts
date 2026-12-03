import type { Action, Direction, Heading, Position, StrategyState, Tank, Tile } from './battle-code';

// Heading 0..3 = north, east, south, west. dy for north is learned from the sensors (default: north = y - 1).
const DX = [0, 1, 0, -1];
const DY = [-1, 0, 1, 0];

// Tuned for a 4-player battle royale: go for headquarters, avoid tank duels and enemy lines of fire.
const TANK_TARGET_PENALTY = 20;  // hunt tanks only when no headquarters is reachable
const MAX_BRICKS_IN_LINE = 3;    // bricks we are willing to shoot through to reach a target
const ENGAGE_DISTANCE = 0;       // do not turn towards aligned tanks that are not aiming at us
const DANGER_FACING = 8;         // extra route cost for a cell an enemy tank is aiming at
const DANGER_TURN = 2;           // extra route cost for a cell an enemy tank could aim at after one turn

interface Goal { extra: number; kind: 'base' | 'tank' }

const STUCK_LIMIT = 2;           // failed moves in a row before we break out of the plan
const ALLOW_U_TURN = false;      // only 90 degree turns: safe if the server rejects 180 degree turns, and not worse in tests
const PREDICT_DISTANCE = 8;      // shoot at an enemy that is driving into our line of fire up to this distance

export function strategy(state: StrategyState): Action {
  // A runtime error forfeits the tank: always fall back to a simple, safe action.
  try {
    const action = decide(state);
    if (!ALLOW_U_TURN && action.type === 'turn') {
      const target = state.directions.indexOf(action.direction);
      if (target === (state.self.dir + 2) % 4) return { type: 'turn', direction: state.directions[(state.self.dir + 1) % 4] };
    }
    return action;
  } catch {
    const ahead = state.sensors.ahead;
    if (ahead.canMove) return { type: 'move' };
    return { type: 'turn', direction: state.directions[(state.self.dir + 1) % 4] };
  }
}

function decide(state: StrategyState): Action {
  const self = state.self;
  const mem = state.memory;
  const cal = calibrate(state);
  const dx = (h: number): number => DX[h] * cal.xSign;
  const dy = (h: number): number => DY[h] * cal.ySign;
  const dirName = (h: number): Direction => state.directions[h];

  // Count moves that did not get us anywhere (blocked by a tank, wrong map assumption, ...).
  const blocked = mem.lastAction === 'move' && mem.lastX === self.x && mem.lastY === self.y;
  const stuck = blocked ? (typeof mem.stuck === 'number' ? mem.stuck : 0) + 1 : 0;
  mem.stuck = stuck;

  const W = state.width;
  const H = state.height;
  const rowMajor = cal.rowMajor;
  const tileAt = (x: number, y: number): Tile | null => {
    if (x < 0 || y < 0 || x >= W || y >= H) return null;
    const t = rowMajor ? state.map[y]?.[x] : state.map[x]?.[y];
    return t ?? null;
  };

  const ownBase = state.base;
  const enemyTanks = state.enemies.filter((t) => t.alive && t.id !== self.id);
  const enemyBases = state.enemyBases.filter((b) => b.active && b.hp > 0 && b.id !== ownBase.id);

  const tankAt = new Map<number, Tank>();
  for (const t of state.players) {
    if (t.alive && t.id !== self.id) tankAt.set(key(t.x, t.y, W), t);
  }

  // Bricks around our own HQ are its armour: never shoot them, never path through them.
  const protectsOwnBase = (x: number, y: number): boolean =>
    Math.abs(x - ownBase.x) <= 1 && Math.abs(y - ownBase.y) <= 1;

  const shot = state.sensors.shot;

  // 1. Fire at anything hostile in the line of fire.
  if (shot.kind === 'tank' && shot.id !== self.id) return remember(mem, self, { type: 'shoot' });
  if (shot.kind === 'base' && shot.id !== ownBase.id) return remember(mem, self, { type: 'shoot' });

  // 2. React to aligned enemy tanks with a clear line of fire.
  const threat = findAlignedEnemy(self, enemyTanks, tileAt, tankAt, W, dx, dy);
  if (threat) {
    const { tank, heading: towards, dist } = threat;
    const facingUs = tank.dir === ((towards + 2) % 4);
    if (facingUs) {
      // Movement resolves before shooting: side-step out of the line if we are already turned sideways.
      const perpendicular = self.dir % 2 !== towards % 2;
      if (perpendicular && state.sensors.ahead.canMove) return remember(mem, self, { type: 'move' });
      return remember(mem, self, { type: 'turn', direction: dirName(towards) });
    }
    if (dist <= ENGAGE_DISTANCE && self.dir !== towards) {
      return remember(mem, self, { type: 'turn', direction: dirName(towards) });
    }
  }

  // 2b. Predictive shot: an enemy that just moved and keeps going will be in our line after movement resolves.
  if (PREDICT_DISTANCE > 0 && shot.kind !== 'tank' && !(shot.kind === 'base' && shot.id === ownBase.id)
    && !(shot.kind === 'brick' && protectsOwnBase(shot.x, shot.y))) {
    const blockedAt = shot.path.length;
    for (const e of enemyTanks) {
      if (e.lastAction !== 'move') continue;
      const nx = e.x + dx(e.dir);
      const ny = e.y + dy(e.dir);
      if (!passableTile(tileAt(nx, ny)) || tankAt.has(key(nx, ny, W))) continue;
      const along = dx(self.dir) !== 0
        ? ny === self.y && Math.sign(nx - self.x) === Math.sign(dx(self.dir))
        : nx === self.x && Math.sign(ny - self.y) === Math.sign(dy(self.dir));
      if (!along) continue;
      const d = Math.abs(nx - self.x) + Math.abs(ny - self.y);
      if (d <= PREDICT_DISTANCE && (shot.kind === 'edge' ? d <= blockedAt : d < blockedAt)) {
        return remember(mem, self, { type: 'shoot' });
      }
    }
  }

  // 3. Stuck on the planned route: clear a brick in front, otherwise try another heading.
  if (stuck >= STUCK_LIMIT) {
    mem.stuck = 0;
    if (shot.kind === 'brick' && shot.path.length <= 1 && !protectsOwnBase(shot.x, shot.y)) {
      return remember(mem, self, { type: 'shoot' });
    }
    const r = (state.seed + state.tick) % 2 === 0 ? 1 : 3;
    return remember(mem, self, { type: 'turn', direction: dirName((self.dir + r) % 4) });
  }

  // 4. Plan a route (with turn costs and brick breaking) to a firing position.
  const goals = buildGoals(enemyBases, enemyTanks, tileAt, protectsOwnBase, W, dx, dy);
  const planned = plan(state, goals, tileAt, tankAt, protectsOwnBase, W, H, dx, dy);
  if (planned) return remember(mem, self, sanitize(planned, state, protectsOwnBase, dirName));

  // 5. Fallback: wander without hurting our own HQ.
  return remember(mem, self, wander(state, protectsOwnBase, dirName));
}

function key(x: number, y: number, w: number): number {
  return y * w + x;
}

// Learns the axis directions and the map layout from sensors.ahead; results persist in memory.
function calibrate(state: StrategyState): { xSign: number; ySign: number; rowMajor: boolean } {
  const mem = state.memory;
  const { self, width: W, height: H, map } = state;
  const ahead = state.sensors.ahead;
  const ax = ahead.x - self.x;
  const ay = ahead.y - self.y;
  if (Math.abs(ax) + Math.abs(ay) === 1) {
    if ((self.dir === 0 || self.dir === 2) && ay !== 0) {
      mem.ySign = ay === (self.dir === 0 ? -1 : 1) ? 1 : -1;
    }
    if ((self.dir === 1 || self.dir === 3) && ax !== 0) {
      mem.xSign = ax === (self.dir === 1 ? 1 : -1) ? 1 : -1;
    }
  }

  if (typeof mem.rowMajor !== 'boolean') {
    if (W !== H) {
      mem.rowMajor = map.length === H;
    } else if (ahead.x >= 0 && ahead.y >= 0 && ahead.x < W && ahead.y < H && ahead.x !== ahead.y) {
      // Square map: compare both readings of the tile in front with what the sensor reports.
      const yx = map[ahead.y]?.[ahead.x];
      const xy = map[ahead.x]?.[ahead.y];
      if (yx !== xy) mem.rowMajor = yx === ahead.terrain;
    }
  }

  return {
    xSign: typeof mem.xSign === 'number' ? mem.xSign : 1,
    ySign: typeof mem.ySign === 'number' ? mem.ySign : 1,
    rowMajor: typeof mem.rowMajor === 'boolean' ? mem.rowMajor : W !== H ? map.length === H : true,
  };
}

function remember(mem: StrategyState['memory'], self: Tank, action: Action): Action {
  mem.lastX = self.x;
  mem.lastY = self.y;
  mem.lastAction = action.type;
  return action;
}

function passableTile(t: Tile | null): boolean {
  return t === 'ground' || t === 'forest';
}

function findAlignedEnemy(
  self: Tank, enemies: Tank[], tileAt: (x: number, y: number) => Tile | null,
  tankAt: Map<number, Tank>, W: number, dx: (h: number) => number, dy: (h: number) => number,
): { tank: Tank; heading: Heading; dist: number } | null {
  let best: { tank: Tank; heading: Heading; dist: number } | null = null;
  for (let h = 0 as Heading; h < 4; h = (h + 1) as Heading) {
    let x = self.x;
    let y = self.y;
    for (let dist = 1; dist < 64; dist++) {
      x += dx(h);
      y += dy(h);
      const t = tileAt(x, y);
      if (t === null) break;
      const tank = tankAt.get(key(x, y, W));
      if (tank) {
        if (enemies.some((e) => e.id === tank.id) && (!best || dist < best.dist)) best = { tank, heading: h, dist };
        break;
      }
      if (!passableTile(t)) break;
    }
  }
  return best;
}

function buildGoals(
  bases: { x: number; y: number }[], tanks: Tank[], tileAt: (x: number, y: number) => Tile | null,
  protectsOwnBase: (x: number, y: number) => boolean, W: number,
  dx: (h: number) => number, dy: (h: number) => number,
): Map<number, Goal> {
  // goal key = cell * 4 + heading the shooter must face
  const goals = new Map<number, Goal>();
  const add = (target: Position, kind: 'base' | 'tank', penalty: number): void => {
    for (let h = 0; h < 4; h++) {
      let x = target.x;
      let y = target.y;
      let bricks = 0;
      for (let step = 1; step < 64; step++) {
        x += dx(h);
        y += dy(h);
        const t = tileAt(x, y);
        if (t === null || t === 'steel' || t === 'base') break;
        if (t === 'brick') {
          if (protectsOwnBase(x, y)) break;
          bricks++;
          if (bricks > MAX_BRICKS_IN_LINE) break;
          continue;
        }
        // Standing here facing back towards the target (opposite of h).
        const k = key(x, y, W) * 4 + ((h + 2) % 4);
        const extra = bricks + penalty;
        const prev = goals.get(k);
        if (!prev || prev.extra > extra) goals.set(k, { extra, kind });
      }
    }
  };
  for (const b of bases) add(b, 'base', 0);
  for (const t of tanks) add(t, 'tank', TANK_TARGET_PENALTY);
  return goals;
}

function plan(
  state: StrategyState, goals: Map<number, Goal>, tileAt: (x: number, y: number) => Tile | null,
  tankAt: Map<number, Tank>, protectsOwnBase: (x: number, y: number) => boolean,
  W: number, H: number, dx: (h: number) => number, dy: (h: number) => number,
): Action | null {
  if (goals.size === 0) return null;
  const self = state.self;
  const N = W * H * 4;

  // Cells an enemy tank can shoot into: expensive to enter (more if the enemy already faces that way).
  const danger = new Float64Array(W * H);
  for (const enemy of state.enemies) {
    if (!enemy.alive || enemy.id === self.id) continue;
    for (let h = 0; h < 4; h++) {
      const cost = h === enemy.dir ? DANGER_FACING : DANGER_TURN;
      let x = enemy.x;
      let y = enemy.y;
      for (let step = 1; step < 64; step++) {
        x += dx(h);
        y += dy(h);
        const t = tileAt(x, y);
        if (!passableTile(t)) break;
        const k = key(x, y, W);
        if (danger[k] < cost) danger[k] = cost;
      }
    }
  }
  const dist = new Float64Array(N).fill(Infinity);
  const first = new Int8Array(N).fill(-1); // first action: 0-3 turn to heading, 4 move, 5 shoot
  const start = key(self.x, self.y, W) * 4 + self.dir;
  dist[start] = 0;

  // Small binary heap of [cost, state].
  const heap: number[][] = [[0, start]];
  const push = (c: number, s: number): void => {
    heap.push([c, s]);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = (): number[] | undefined => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0 && last) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };

  let bestTotal = Infinity;
  let bestFirst = -1;
  while (heap.length > 0) {
    const item = pop();
    if (!item) break;
    const [c, s] = item;
    if (c > dist[s] || c >= bestTotal) continue;

    const goal = goals.get(s);
    if (goal) {
      const total = c + goal.extra + 1;
      if (total < bestTotal) {
        bestTotal = total;
        bestFirst = s === start ? 5 : first[s];
      }
    }

    const cell = s >> 2;
    const h = s & 3;
    const x = cell % W;
    const y = (cell - x) / W;
    const relax = (ns: number, nc: number, act: number): void => {
      if (nc < dist[ns]) {
        dist[ns] = nc;
        first[ns] = s === start ? act : first[s];
        push(nc, ns);
      }
    };

    for (let nh = 0; nh < 4; nh++) {
      if (nh === h) continue;
      if (!ALLOW_U_TURN && nh === (h + 2) % 4) continue;
      relax(cell * 4 + nh, c + 1, nh);
    }
    const nx = x + dx(h);
    const ny = y + dy(h);
    const t = tileAt(nx, ny);
    if (t === null) continue;
    if (tankAt.has(key(nx, ny, W))) continue;
    const nk = key(nx, ny, W);
    if (passableTile(t)) relax(nk * 4 + h, c + 1 + danger[nk], 4);
    else if (t === 'brick' && !protectsOwnBase(nx, ny)) relax(nk * 4 + h, c + 2 + danger[nk], 5);
  }

  if (bestFirst < 0) return null;
  if (bestFirst === 4) return { type: 'move' };
  if (bestFirst === 5) return { type: 'shoot' };
  return { type: 'turn', direction: state.directions[bestFirst] };
}

// Last safety net before an action leaves: never shoot our own HQ or its armour, never bump into walls.
function sanitize(
  action: Action, state: StrategyState, protectsOwnBase: (x: number, y: number) => boolean,
  dirName: (h: number) => Direction,
): Action {
  const shot = state.sensors.shot;
  const ahead = state.sensors.ahead;
  if (action.type === 'shoot') {
    if (shot.kind === 'base' && shot.id === state.base.id) return wander(state, protectsOwnBase, dirName);
    if (shot.kind === 'brick' && protectsOwnBase(shot.x, shot.y)) return wander(state, protectsOwnBase, dirName);
    if (shot.kind === 'steel' || shot.kind === 'edge') return wander(state, protectsOwnBase, dirName);
    return action;
  }
  if (action.type === 'move' && !ahead.canMove) {
    if (ahead.terrain === 'brick' && !protectsOwnBase(ahead.x, ahead.y) && shot.kind === 'brick') return { type: 'shoot' };
    return wander(state, protectsOwnBase, dirName);
  }
  return action;
}

function wander(
  state: StrategyState, protectsOwnBase: (x: number, y: number) => boolean,
  dirName: (h: number) => Direction,
): Action {
  const mem = state.memory;
  const self = state.self;
  const ahead = state.sensors.ahead;
  const shot = state.sensors.shot;
  const stuck = mem.lastAction === 'move' && mem.lastX === self.x && mem.lastY === self.y;
  if (ahead.canMove && !stuck) return { type: 'move' };
  if (shot.kind === 'brick' && !protectsOwnBase(shot.x, shot.y) && shot.path.length <= 2) return { type: 'shoot' };
  // Turn pseudo-randomly but deterministically to avoid getting locked in a loop.
  const r = (state.seed + state.tick * 7 + self.id * 13) % 3;
  return { type: 'turn', direction: dirName((self.dir + 1 + r) % 4) };
}
