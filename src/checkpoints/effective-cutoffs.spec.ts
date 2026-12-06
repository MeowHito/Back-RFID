import { CheckpointsService } from './checkpoints.service';
import { RunnersService } from '../runners/runners.service';

// Private static helpers — pure, so they are exercised directly.
const effectiveCutoffs = (CheckpointsService as any).effectiveCutoffs as (
    map: Record<string, string>, legacy: string | undefined, categories: string[],
) => Record<string, string>;
const isLeftoverSystemNote = (RunnersService as any).isLeftoverSystemNote as (
    incoming: string | undefined, existing: string | undefined,
) => boolean;
const isStoppedStatus = (RunnersService as any).isStoppedStatus as (s: unknown) => boolean;

const L = '2026-05-23T21:00+07:00';

describe('CheckpointsService.effectiveCutoffs', () => {
    it('spreads the legacy cut-off over every distance while the per-distance map is empty', () => {
        expect(effectiveCutoffs({}, L, ['10K', '50K'])).toEqual({ '10K': L, '50K': L });
    });

    it('ignores the legacy cut-off once any per-distance value exists', () => {
        expect(effectiveCutoffs({ '50K': L }, '2026-05-23T23:00+07:00', ['10K', '50K'])).toEqual({ '50K': L });
    });

    it('treats blanks and "-" as unset', () => {
        expect(effectiveCutoffs({ '10K': '', '50K': '-' }, L, ['10K'])).toEqual({ '10K': L });
        expect(effectiveCutoffs({}, '-', ['10K'])).toEqual({});
    });

    it('clearing one distance after the hand-over reads as removed for that distance only', () => {
        const before = effectiveCutoffs({}, L, ['10K', '50K']);
        const after = effectiveCutoffs({ '50K': L }, '', ['10K', '50K']);
        expect(before['10K']).toBe(L);
        expect(after['10K']).toBeUndefined();
        expect(after['50K']).toBe(L);
    });
});

describe('RunnersService status-lift helpers', () => {
    it('recognises DNF/DNS/DQ as stopped, case-insensitively', () => {
        expect(['dq', 'DNF', 'dns'].every(s => isStoppedStatus(s))).toBe(true);
        expect(['finished', 'in_progress', '', undefined].some(s => isStoppedStatus(s))).toBe(false);
    });

    it('drops the system "Auto DQ" note when it comes back unchanged or not at all', () => {
        const note = 'Auto DQ: finished without a START record';
        expect(isLeftoverSystemNote(note, note)).toBe(true);
        expect(isLeftoverSystemNote(undefined, note)).toBe(true);
    });

    it('keeps a note the admin typed or changed, and any non-system note', () => {
        expect(isLeftoverSystemNote('Chip fell off, verified on video', 'Auto DQ: finished without a START record')).toBe(false);
        expect(isLeftoverSystemNote('Withdraw', 'Withdraw')).toBe(false);
    });
});
