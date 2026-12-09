export type SetupProgressEvent =
	| {
			version: 1;
			type: "download";
			phase: "start";
			label: string;
			received: number;
			total: number;
	  }
	| {
			version: 1;
			type: "download";
			phase: "progress";
			label: string;
			received: number;
			total: number;
			speedBytesPerSecond?: number;
			etaSeconds?: number;
	  }
	| {
			version: 1;
			type: "download";
			phase: "end";
			label: string;
			received: number;
			total: number;
			success: boolean;
	  }
	| {
			version: 1;
			type: "activity";
			phase: "start";
			label: string;
	  }
	| {
			version: 1;
			type: "activity";
			phase: "end";
			label: string;
			success: boolean;
	  };

export function serializeSetupProgressEvent(event: SetupProgressEvent): string;
export function parseSetupProgressLine(line: string): SetupProgressEvent | null;
export function emitSetupProgress(event: SetupProgressEvent): void;
export function startActivity(label: string): (success: boolean) => void;
