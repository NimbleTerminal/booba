import type { ProgramStatusReport } from '@nimbleterminal/ntwebterm';

export type { ProgramStatusReport };

export interface ProgramStatusSource {
    onProgramStatus?: (listener: (report: ProgramStatusReport) => void) => { dispose(): void };
}

