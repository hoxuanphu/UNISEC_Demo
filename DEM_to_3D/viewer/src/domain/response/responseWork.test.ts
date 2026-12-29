import { describe, expect, it } from 'vitest';
import raw from '../../../public/scenarios/che-tao/v0.3/incident.json';
import { validateIncidentPacket } from '../../data/incidentPacket';
import { roadHazardIds } from '../roads/roadHazards';
import { deriveIncidentWorkspace } from './deriveIncidentWorkspace';
import { responseWork, restoreWork, workEntry, workSignatureDigest, workState } from './responseWork';
import { journalRecords } from '../../features/incident/journalRecords';
import { scenarioProperties } from './scenarioProperties';
import type { ScenarioEdit } from './scenarioEdits';

const packet = validateIncidentPacket(raw);
describe('Response work and journal', () => {
  it('prioritises new reports, contact loss and access gaps without claiming isolation or official alerts', () => {
    const snapshot = deriveIncidentWorkspace(packet, false),
      tasks = responseWork(packet, snapshot, false);
    expect(tasks[0].kind).toBe('report');
    expect(new Set(tasks.map((task) => task.id)).size).toBe(tasks.length);
    expect(tasks.some((task) => task.kind === 'contact')).toBe(true);
    expect(tasks.some((task) => task.id === 'access:NK')).toBe(false); // Initial bypass still exists.
    const revised = responseWork(packet, deriveIncidentWorkspace(packet, true), true);
    expect(revised.some((task) => task.kind === 'report')).toBe(false);
    expect(revised.filter((task) => task.id.startsWith('access:')).length).toBeGreaterThan(
      tasks.filter((task) => task.id.startsWith('access:')).length
    );
  });
  it('requires a result for completed/waiting work and never changes the incident snapshot', () => {
    const snapshot = deriveIncidentWorkspace(packet, false),
      before = JSON.stringify(snapshot.roads);
    const task = responseWork(packet, snapshot, false).find((task) => task.kind === 'access')!;
    expect(() => workEntry(task, 'done', '', '', '2026-10-08T04:00:00Z')).toThrow();
    expect(() => workEntry(task, 'blocked', ' ', '', '2026-10-08T04:00:00Z')).toThrow();
    const entry = workEntry(task, 'done', 'Requested a field survey', 'Duty officer', '2026-10-08T04:00:00Z');
    expect(workState(task, [entry]).status).toBe('done');
    expect(JSON.stringify(snapshot.roads)).toBe(before);
    expect(restoreWork([entry])).toEqual([entry]);
    expect(() => restoreWork([{ ...entry, owner: '' }])).toThrow();
    expect(() => restoreWork([entry, entry])).toThrow();
  });
  it('reopens a task when its supporting evidence changes while retaining its prior record', () => {
    const task = responseWork(packet, deriveIncidentWorkspace(packet, false), false).find(
      (task) => task.kind === 'contact'
    )!;
    const entry = workEntry(task, 'active', '', 'Officer', '2026-10-08T04:00:00Z');
    expect(workState({ ...task, signature: 'new-evidence' }, [entry])).toMatchObject({
      status: 'pending',
      changed: true
    });
    expect(entry.status).toBe('active');
  });
  it('keeps report observation time, receipt time, analysis and local actions distinct', () => {
    const records = journalRecords(packet, [], null);
    expect(records.filter((record) => record.kind === 'report')).toHaveLength(packet.evidence.length + 1);
    expect(records.filter((record) => record.kind === 'analysis')).toHaveLength(packet.incident.timeline.length);
    expect(records.every((record) => Number.isFinite(Date.parse(record.at)))).toBe(true);
    const report = records.find((record) => record.id === packet.report.evidence.id)!;
    expect(report.at).toBe(packet.report.evidence.receivedAt);
    expect(report.record?.observedAt).toBe(packet.report.evidence.observedAt);
    expect(journalRecords(packet, [], '2026-10-08T04:00:00Z')[0].kind).toBe('revision');
  });
});

describe('verification work follows the evidence', () => {
  const confirm = (hazardId: string): ScenarioEdit => {
    const hazard = packet.hazards.find((item) => item.id === hazardId)!;
    const from = scenarioProperties(hazard);
    return {
      id: 'confirm',
      at: '2026-10-14T06:00:00Z',
      author: { id: 'manager', name: 'Coordinator' },
      target: { type: 'hazard', id: hazardId, name: hazard.name[0] },
      change: { kind: 'properties', from, to: { ...from, observation: 'reported' } },
      note: 'Checked on site'
    };
  };

  it('asks for an on-site check of each suspected hazard until it is confirmed', () => {
    const suspected = packet.hazards.find((item) => item.observation === 'suspected')!;
    expect(
      responseWork(packet, deriveIncidentWorkspace(packet, false), false).some(
        (task) => task.id === `hazard:${suspected.id}`
      )
    ).toBe(true);
    const confirmed = deriveIncidentWorkspace(packet, false, [confirm(suspected.id)]);
    expect(confirmed.hazards.find((item) => item.id === suspected.id)?.observation).toBe('reported');
    expect(responseWork(packet, confirmed, false).some((task) => task.id === `hazard:${suspected.id}`)).toBe(false);
  });

  it('asks to check a passable road that a mapped landslide affects, but not one it only threatens', () => {
    const snapshot = deriveIncidentWorkspace(packet, false);
    const road = snapshot.roads.find((item) => item.status === 'open')!;
    const link = { areaId: 'area-1', areaName: 'Vùng A', roadId: road.id };
    expect(
      responseWork(packet, snapshot, false, [{ ...link, relation: 'threatens' }]).some(
        (task) => task.id === `road:${road.id}`
      )
    ).toBe(false);
    const task = responseWork(packet, snapshot, false, [{ ...link, relation: 'affected' }]).find(
      (item) => item.id === `road:${road.id}`
    );
    expect(task?.reason[0]).toContain('Vùng A');
  });

  it('R-01: produces a fixed-length deterministic SHA-256 signature even with 15+ evidence records and matches legacy raw JSON signatures', () => {
    // Verify NIST FIPS 180-4 SHA-256 vectors + multi-byte UTF-8/surrogate-pair parity
    expect(workSignatureDigest('')).toBe('sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(workSignatureDigest('abc')).toBe('sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(workSignatureDigest('Bản ghi thực địa Chế Tạo — sạt lở 🚧 2026')).toBe(
      'sha256:6b910b5dd7237439f6597b7dfc2d908bb6a6bf8bc02760dd32d3353436c88587'
    );

    const baseSnapshot = deriveIncidentWorkspace(packet, false);
    const road = baseSnapshot.roads.find((item) => item.status === 'uncertain') ?? baseSnapshot.roads[0];
    const hazardId = roadHazardIds(road)[0] ?? 'H-01';
    const manyEvidence = Array.from({ length: 15 }, (_, i) => ({
      id: `EV-${i}`,
      hazardId,
      type: 'field-report' as const,
      observedAt: `2026-09-12T08:${String(i).padStart(2, '0')}:00+07:00`,
      receivedAt: `2026-09-12T08:${String(i).padStart(2, '0')}:30+07:00`,
      source: ['Tổ thực địa', 'Field team'] as [string, string],
      finding: [
        `Bản ghi bằng chứng thực địa số ${i} tại đoạn đường sạt lở nghiêm trọng`,
        `Field evidence record #${i} describing severe landslide displacement along corridor`
      ] as [string, string],
      limitation: ['Cần xác minh bổ sung', 'Needs further check'] as [string, string]
    }));
    const richSnapshot = {
      ...baseSnapshot,
      roads: baseSnapshot.roads.map((r) =>
        r.id === road.id ? { ...r, status: 'uncertain' as const, hazardIds: [hazardId], hz: hazardId } : r
      ),
      evidence: [...baseSnapshot.evidence, ...manyEvidence]
    };

    const task = responseWork(packet, richSnapshot, false).find((item) => item.id === `road:${road.id}`)!;
    expect(task).toBeDefined();
    expect(task.signature).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(task.signature.length).toBe(71);

    // Same evidence produces identical signature; changing one finding invalidates it
    const taskSame = responseWork(packet, richSnapshot, false).find((item) => item.id === `road:${road.id}`)!;
    expect(taskSame.signature).toBe(task.signature);
    const mutatedSnapshot = {
      ...richSnapshot,
      evidence: richSnapshot.evidence.map((e) =>
        e.id === 'EV-14' ? { ...e, finding: ['Đã thay đổi', 'Changed'] as [string, string] } : e
      )
    };
    const taskMutated = responseWork(packet, mutatedSnapshot, false).find((item) => item.id === `road:${road.id}`)!;
    expect(taskMutated.signature).not.toBe(task.signature);

    // Backwards compatibility: legacy raw JSON signature stored before SHA-256 hashing still matches!
    const records = richSnapshot.evidence.filter((item) => [hazardId].includes(item.hazardId));
    const legacyRawSignature = JSON.stringify([
      'uncertain',
      [hazardId],
      records.map((r) => [r.id, r.observedAt, r.finding])
    ]);
    expect(legacyRawSignature.length).toBeGreaterThan(512);
    const legacyEntry = workEntry(
      { ...task, signature: legacyRawSignature },
      'done',
      'Completed before upgrade',
      'Officer',
      '2026-09-12T09:00:00Z'
    );
    expect(workState(task, [legacyEntry])).toMatchObject({ status: 'done', changed: false });
    expect(workState(taskMutated, [legacyEntry])).toMatchObject({ status: 'pending', changed: true });
  });
});
