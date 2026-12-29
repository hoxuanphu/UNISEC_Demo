import { communitiesForHazard, roadHazardIds } from '../roads/roadHazards';
import type { IncidentPacket } from '../../data/incidentPacket';
import type { IncidentWorkspaceSnapshot } from './deriveIncidentWorkspace';

export type WorkStatus = 'pending' | 'active' | 'blocked' | 'done';
export type ResponseWork = {
  id: string;
  signature: string;
  title: [string, string];
  action: [string, string];
  subject: [string, string];
  completion: [string, string];
  reason: [string, string];
  objectId: string;
  priority: number;
  kind: 'report' | 'contact' | 'access';
};
export type WorkEntry = {
  id: string;
  taskId: string;
  signature: string;
  title: [string, string];
  objectId: string;
  status: WorkStatus;
  note: string;
  owner: string;
  at: string;
};
export const workStatusText: Record<WorkStatus, [string, string]> = {
  pending: ['Chưa xử lý', 'Pending'],
  active: ['Đang xử lý', 'In progress'],
  blocked: ['Chờ hỗ trợ', 'Waiting for support'],
  done: ['Hoàn tất', 'Completed']
};

/** A mapped landslide area linked to a road; "affected" areas need the road checked. */
export type AreaRoadLink = { areaId: string; areaName: string; roadId: string; relation: 'threatens' | 'affected' };

// Pure synchronous FIPS 180-4 SHA-256 so domain work signatures stay fixed-length (71 chars)
// with zero browser/DOM/WebCrypto dependencies (compatible with tsconfig.core.json).
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
] as const;

const SHA256_INIT: readonly [number, number, number, number, number, number, number, number] = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
];

function utf8Bytes(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        i++;
      }
    }
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    else
      bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  return new Uint8Array(bytes);
}

function sha256HexSync(text: string): string {
  const msg = utf8Bytes(text);
  const bitLen = msg.length * 8;
  const paddedLen = Math.ceil((msg.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(msg);
  padded[msg.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let [h0, h1, h2, h3, h4, h5, h6, h7] = SHA256_INIT;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('');
}

/** Fixed-length (71-char) deterministic digest of canonical task evidence. */
export function workSignatureDigest(canonicalPayload: string): string {
  return `sha256:${sha256HexSync(canonicalPayload)}`;
}

/**
 * Compare a stored work-event signature against a task's current signature.
 * Preserves backwards compatibility with legacy raw JSON signatures persisted before SHA-256 hashing.
 */
export function workSignatureMatches(storedSignature: string, taskSignature: string): boolean {
  if (storedSignature === taskSignature) return true;
  if (taskSignature.startsWith('sha256:') && !storedSignature.startsWith('sha256:')) {
    return workSignatureDigest(storedSignature) === taskSignature;
  }
  if (storedSignature.startsWith('sha256:') && !taskSignature.startsWith('sha256:')) {
    return workSignatureDigest(taskSignature) === storedSignature;
  }
  return false;
}

/** Work obligations are derived from evidence. Finishing a check is where its result is
 * recorded against the road or hazard (see ResponseWorkDialog), never silently here. */
export function responseWork(
  packet: IncidentPacket,
  snapshot: IncidentWorkspaceSnapshot,
  applied: boolean,
  areaLinks: AreaRoadLink[] = []
): ResponseWork[] {
  const tasks: ResponseWork[] = [];
  if (!applied)
    tasks.push({
      id: `report:${packet.report.id}`,
      signature: workSignatureDigest(packet.report.evidence.id),
      title: ['Kiểm tra báo cáo mới', 'Review new report'],
      action: ['Kiểm tra báo cáo', 'Review report'],
      subject: packet.roads.find((road) => road.id === packet.report.roadId)?.name ?? packet.report.evidence.source,
      completion: ['Đối chiếu báo cáo trước khi cập nhật bản đồ.', 'Review the report before updating the map.'],
      reason: packet.report.evidence.finding,
      objectId: `road:${packet.report.roadId}`,
      priority: 0,
      kind: 'report'
    });
  for (const community of snapshot.communities) {
    const assessment = snapshot.assessments.get(community.id)!;
    if (packet.signals[community.id].communication === 'lost')
      tasks.push({
        id: `contact:${community.id}`,
        signature: workSignatureDigest(JSON.stringify(packet.signals[community.id])),
        title: [`Liên lạc với ${community.name}`, `Contact ${community.name}`],
        action: ['Xác minh liên lạc', 'Check contact'],
        subject: [community.name, community.name],
        completion: [
          'Tình trạng liên lạc, nhu cầu hỗ trợ và thời điểm xác nhận.',
          'Contact status, support needs and confirmation time.'
        ],
        reason: ['Mất liên lạc. Chưa có cập nhật tình hình tại địa bàn.', 'Contact lost. No current community update.'],
        objectId: `community:${community.id}`,
        priority: community.prio,
        kind: 'contact'
      });
    if (assessment.access === 'unmapped' || assessment.access === 'blocked')
      tasks.push({
        id: `access:${community.id}`,
        signature: workSignatureDigest(
          JSON.stringify([
            assessment.access,
            assessment.hazardIds,
            snapshot.roads
              .filter((road) => roadHazardIds(road).some((id) => assessment.hazardIds.includes(id)))
              .map((road) => [road.id, road.status, road.note])
          ])
        ),
        title: [
          `${assessment.access === 'unmapped' ? 'Rà soát dữ liệu đường vào' : 'Xác minh phương án tiếp cận'} ${community.name}`,
          `${assessment.access === 'unmapped' ? 'Map access to' : 'Review access to'} ${community.name}`
        ],
        action:
          assessment.access === 'unmapped'
            ? ['Rà soát dữ liệu đường', 'Review road data']
            : ['Xác minh phương án tiếp cận', 'Verify access options'],
        subject: [community.name, community.name],
        completion:
          assessment.access === 'unmapped'
            ? [
                'Nguồn và đường tiếp cận đã kiểm tra, hoặc dữ liệu còn thiếu.',
                'Sources and access roads checked, or remaining data gaps.'
              ]
            : [
                'Phương án thay thế, đoạn chưa rõ và nguồn xác minh.',
                'Alternative access, unresolved sections and verification source.'
              ],
        reason: assessment.reason,
        objectId: `community:${community.id}`,
        priority: community.prio,
        kind: 'access'
      });
  }
  const affectedBy = (roadId: string) =>
    areaLinks.filter((link) => link.roadId === roadId && link.relation === 'affected');
  // Uncertain roads, and roads still shown passable although a mapped landslide affects them.
  for (const road of snapshot.roads.filter(
    (road) => road.status === 'uncertain' || (road.status === 'open' && affectedBy(road.id).length)
  )) {
    const records = snapshot.evidence.filter((item) => roadHazardIds(road).includes(item.hazardId)),
      record = records[0];
    const areas = affectedBy(road.id);
    tasks.push({
      id: `road:${road.id}`,
      signature: workSignatureDigest(
        JSON.stringify([
          road.status,
          roadHazardIds(road),
          records.map((r) => [r.id, r.observedAt, r.finding]),
          ...(snapshot.statusEditIds.has(road.id) ? [snapshot.statusEditIds.get(road.id)] : []),
          ...(areas.length ? [areas.map((area) => area.areaId).sort()] : [])
        ])
      ),
      title: [`Xác minh ${road.name[0].replace(/^./, (c) => c.toLocaleLowerCase())}`, `Verify ${road.name[1]}`],
      action: ['Xác minh khả năng đi qua', 'Verify passage'],
      subject: road.name,
      completion: [
        'Khả năng đi qua, loại phương tiện và thời điểm kiểm tra.',
        'Passability, vehicle type and inspection time.'
      ],
      reason:
        road.status === 'open' && areas.length
          ? [
              `Vùng sạt lở đã khoanh ảnh hưởng đoạn này: ${areas.map((area) => area.areaName).join(', ')}.`,
              `Mapped landslide affects this section: ${areas.map((area) => area.areaName).join(', ')}.`
            ]
          : (record?.finding ?? road.note ?? ['Chưa xác minh khả năng đi qua.', 'Passability not verified.']),
      objectId: `road:${road.id}`,
      priority: snapshot.communities.some(
        (community) =>
          community.prio === 1 &&
          [snapshot.routes.get(community.id)?.candidate, snapshot.routes.get(community.id)?.direct].some((route) =>
            route?.segs.some((segment) => segment.id === road.id)
          )
      )
        ? 1
        : 2,
      kind: 'access'
    });
  }
  // A suspected hazard stays a hypothesis until someone checks it on site.
  for (const hazard of snapshot.hazards.filter((item) => item.observation === 'suspected')) {
    const record = snapshot.evidence.find((item) => item.hazardId === hazard.id);
    tasks.push({
      id: `hazard:${hazard.id}`,
      signature: workSignatureDigest(JSON.stringify([hazard.observation, hazard.projected, record?.id ?? null])),
      title: [`Kiểm chứng ${hazard.name[0].replace(/^./, (c) => c.toLocaleLowerCase())}`, `Verify ${hazard.name[1]}`],
      action: ['Kiểm chứng tại hiện trường', 'Verify on site'],
      subject: hazard.name,
      completion: [
        'Có hay không có hiện tượng, phạm vi và ảnh hưởng tới đường.',
        'Whether it is present, its extent and any road impact.'
      ],
      reason: record?.limitation ?? ['Chưa kiểm chứng thực địa.', 'Not verified on site.'],
      objectId: `hazard:${hazard.id}`,
      priority: communitiesForHazard(snapshot.communities, snapshot.routes, hazard.id).some(
        (community) => community.prio === 1
      )
        ? 1
        : 2,
      kind: 'access'
    });
  }
  return tasks.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
}

export type WorkLatestMap = Readonly<Record<string, WorkEntry>>;

export function latestWorkByTask(entries: readonly WorkEntry[]): Record<string, WorkEntry> {
  const byTask: Record<string, WorkEntry> = {};
  for (const entry of entries) {
    byTask[entry.taskId] = entry;
  }
  return byTask;
}

export function workState(task: ResponseWork, entries: WorkEntry[], latestByTask?: WorkLatestMap) {
  const latest = latestByTask?.[task.id] ?? [...entries].reverse().find((entry) => entry.taskId === task.id);
  const current = latest && workSignatureMatches(latest.signature, task.signature) ? latest : undefined;
  return {
    status: current?.status ?? ('pending' as WorkStatus),
    owner: current?.owner ?? '',
    note: current?.note ?? '',
    changed: Boolean(latest && !current)
  };
}
export function workEntry(task: ResponseWork, status: WorkStatus, note: string, owner: string, at: string): WorkEntry {
  if (!['pending', 'active', 'blocked', 'done'].includes(status) || !Number.isFinite(Date.parse(at)))
    throw new Error('Invalid work status/date');
  if ((status === 'blocked' || status === 'done') && !note.trim()) throw new Error('A result or reason is required');
  if (status !== 'pending' && !owner.trim()) throw new Error('An owner is required');
  return {
    id: crypto.randomUUID(),
    taskId: task.id,
    signature: task.signature,
    title: task.title,
    objectId: task.objectId,
    status,
    note: note.trim().slice(0, 1000),
    owner: owner.trim().slice(0, 100),
    at
  };
}
export function restoreWork(raw: unknown): WorkEntry[] {
  if (!Array.isArray(raw) || raw.length > 500) throw new Error('Invalid work history');
  const ids = new Set<string>();
  return raw.map((value: WorkEntry) => {
    if (
      !value ||
      ['id', 'taskId', 'signature', 'objectId', 'note', 'owner', 'at'].some(
        (key) => typeof value[key as keyof WorkEntry] !== 'string'
      ) ||
      !Array.isArray(value.title) ||
      value.title.length !== 2 ||
      value.title.some((text) => typeof text !== 'string') ||
      !['pending', 'active', 'blocked', 'done'].includes(value.status) ||
      !Number.isFinite(Date.parse(value.at)) ||
      ids.has(value.id) ||
      value.note.length > 1000 ||
      value.owner.length > 100 ||
      (value.status !== 'pending' && !value.owner.trim()) ||
      ((value.status === 'done' || value.status === 'blocked') && !value.note.trim())
    )
      throw new Error('Invalid work history');
    ids.add(value.id);
    return value;
  });
}
