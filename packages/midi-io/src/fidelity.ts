/**
 * Structured 5-category fidelity tracker & report builder (`MidiFidelityReport`).
 *
 * Guarantees that neither import nor export ever claims `lossless: true` when any
 * event or attribute is converted, unsupported, dropped, or defaulted.
 */

import type {
  MidiFidelityCategory,
  MidiFidelityEntry,
  MidiFidelityReport,
  MidiFidelitySeverity,
} from './types.js';

interface MutableEntry {
  category: MidiFidelityCategory;
  eventType: string;
  count: number;
  reason: string;
  severity: MidiFidelitySeverity;
}

export class FidelityTracker {
  private readonly map = new Map<string, MutableEntry>();
  private readonly extraWarnings: string[] = [];

  constructor(private readonly direction: 'import' | 'export') {}

  record(
    category: MidiFidelityCategory,
    eventType: string,
    count: number,
    reason: string,
    severity?: MidiFidelitySeverity,
  ): void {
    if (count <= 0) return;
    const key = `${category}::${eventType}::${reason}`;
    const existing = this.map.get(key);
    const resolvedSeverity: MidiFidelitySeverity =
      severity ??
      (category === 'unsupported' || category === 'dropped' || category === 'converted'
        ? 'warning'
        : 'info');
    if (existing) {
      existing.count += count;
    } else {
      this.map.set(key, {
        category,
        eventType,
        count,
        reason,
        severity: resolvedSeverity,
      });
    }
  }

  addWarning(message: string): void {
    if (message && !this.extraWarnings.includes(message)) {
      this.extraWarnings.push(message);
    }
  }

  build(): MidiFidelityReport {
    const entries: MidiFidelityEntry[] = [...this.map.values()].map((e) => ({
      category: e.category,
      eventType: e.eventType,
      count: e.count,
      reason: e.reason,
      severity: e.severity,
    }));

    const categoryOrder: Record<MidiFidelityCategory, number> = {
      unsupported: 0,
      dropped: 1,
      converted: 2,
      defaulted: 3,
      preserved: 4,
    };
    entries.sort((a, b) => {
      if (categoryOrder[a.category] !== categoryOrder[b.category]) {
        return categoryOrder[a.category] - categoryOrder[b.category];
      }
      return a.eventType < b.eventType ? -1 : a.eventType > b.eventType ? 1 : 0;
    });

    const preserved: MidiFidelityEntry[] = [];
    const converted: MidiFidelityEntry[] = [];
    const unsupported: MidiFidelityEntry[] = [];
    const dropped: MidiFidelityEntry[] = [];
    const defaulted: MidiFidelityEntry[] = [];

    let preservedTotal = 0;
    let convertedTotal = 0;
    let unsupportedTotal = 0;
    let droppedTotal = 0;
    let defaultedTotal = 0;

    const warnings: string[] = [...this.extraWarnings];

    for (const entry of entries) {
      switch (entry.category) {
        case 'preserved':
          preserved.push(entry);
          preservedTotal += entry.count;
          break;
        case 'converted':
          converted.push(entry);
          convertedTotal += entry.count;
          break;
        case 'unsupported':
          unsupported.push(entry);
          unsupportedTotal += entry.count;
          break;
        case 'dropped':
          dropped.push(entry);
          droppedTotal += entry.count;
          break;
        case 'defaulted':
          defaulted.push(entry);
          defaultedTotal += entry.count;
          break;
      }
      if (entry.severity === 'warning') {
        warnings.push(`[${entry.category.toUpperCase()}] ${entry.eventType} (${entry.count}): ${entry.reason}`);
      }
    }

    const hasDataLossRisk =
      convertedTotal > 0 || unsupportedTotal > 0 || droppedTotal > 0 || defaultedTotal > 0;

    return {
      direction: this.direction,
      lossless: !hasDataLossRisk,
      hasDataLossRisk,
      totals: {
        preserved: preservedTotal,
        converted: convertedTotal,
        unsupported: unsupportedTotal,
        dropped: droppedTotal,
        defaulted: defaultedTotal,
      },
      entries,
      warnings,
      summaryByCategory: {
        preserved,
        converted,
        unsupported,
        dropped,
        defaulted,
      },
    };
  }
}

export function describeMetaEventType(metaType: number): string {
  switch (metaType) {
    case 0x00:
      return 'meta_sequence_number';
    case 0x01:
      return 'meta_text';
    case 0x04:
      return 'meta_instrument_name';
    case 0x05:
      return 'meta_lyric';
    case 0x06:
      return 'meta_marker';
    case 0x07:
      return 'meta_cue_point';
    case 0x08:
      return 'meta_program_name';
    case 0x09:
      return 'meta_device_name';
    case 0x20:
      return 'meta_channel_prefix';
    case 0x21:
      return 'meta_midi_port';
    case 0x54:
      return 'meta_smpte_offset';
    case 0x7f:
      return 'meta_sequencer_specific';
    default:
      return `meta_0x${metaType.toString(16).toUpperCase().padStart(2, '0')}`;
  }
}
