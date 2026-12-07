export type DependencyKind = 'requires' | 'contract' | 'verifies' | 'soft';

export interface TypedDependency {
  readonly id: string;
  readonly kind: DependencyKind;
}

export type DependencyInput = string | { readonly id: string; readonly kind?: string | null };

export interface AcceptanceCriterion {
  readonly id: string;
  readonly text: string;
  readonly test?: string;
  readonly done: boolean;
}

export interface TaskEvidence {
  readonly class: string;
  readonly target: string;
  readonly verified?: boolean;
}

export interface TaskSections {
  goal?: string;
  boundary?: string;
  precision?: string;
  contract?: string;
  mechanism?: string;
  validation?: string;
  drift?: string;
  importedContext?: string;
}

export interface TaskGuideAc {
  readonly id: string;
  readonly d: number;
  readonly t: string;
  readonly c?: string;
}

export interface TaskGuide {
  readonly f?: string;
  readonly g?: string;
  readonly s?: readonly string[];
  readonly b?: readonly string[];
  readonly vc?: string;
  readonly ac?: readonly TaskGuideAc[];
  readonly d?: readonly string[];
}

export interface BoardTask {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly parent?: string;
  readonly kind?: string;
  readonly area?: string;
  readonly vertical?: string;
  readonly slice?: string;
  readonly capability?: string | readonly string[];
  readonly milestone?: string;
  readonly release?: string;
  readonly horizon?: string;
  readonly priority?: string;
  readonly lane?: string;
  readonly seam?: string;
  readonly ops?: boolean;
  readonly deps?: readonly string[];
  readonly typedDeps?: readonly TypedDependency[];
  readonly docs?: readonly string[];
  readonly evidence?: readonly TaskEvidence[];
  readonly ac?: readonly AcceptanceCriterion[];
  readonly labels?: readonly string[];
  readonly aliases?: readonly string[];
  readonly sections?: TaskSections;
  readonly guide?: TaskGuide;
  readonly revision?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface SerializedReason {
  readonly seam: string;
  readonly holderId?: string;
  readonly recommendedFirstId: string;
}

export interface WaveTask {
  readonly id: string;
  readonly wave: number;
  readonly seam?: string;
  readonly openDepIds: readonly string[];
  readonly unlockCount: number;
  readonly downstreamDepth: number;
  readonly parallelSafe: boolean;
  readonly serializedReason?: SerializedReason;
}

export interface AutoWave {
  readonly wave: number;
  readonly tasks: readonly WaveTask[];
}

export interface InvalidWaveTask {
  readonly taskId: string;
  readonly reason: 'cycle' | 'missing_dependency';
  readonly missingIds?: readonly string[];
  readonly cycleIds?: readonly string[];
}

export interface AutoWavePlan {
  readonly waves: readonly AutoWave[];
  readonly waveById: Readonly<Record<string, number>>;
  readonly invalid: readonly InvalidWaveTask[];
}

export interface BoardLane {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly note?: string;
}

export interface WavePlan {
  readonly waveById: Readonly<Record<string, number>>;
  readonly waveLabelById: Readonly<Record<string, string>>;
  readonly directUnblocks: Readonly<Record<string, readonly string[]>>;
  readonly transitiveUnlockCount: Readonly<Record<string, number>>;
  readonly criticalPath: readonly string[];
  readonly cycles: readonly string[];
  readonly laneById: Readonly<Record<string, string>>;
  readonly seamById: Readonly<Record<string, string>>;
  readonly lanes: readonly BoardLane[];
  readonly contractBlockersById: Readonly<Record<string, readonly string[]>>;
  readonly verifiesById: Readonly<Record<string, readonly string[]>>;
  readonly verifiedBy: Readonly<Record<string, readonly string[]>>;
}

export interface BoardCheckpoint {
  readonly id: string;
  readonly code?: string;
  readonly name: string;
  readonly waves?: string;
  readonly goal?: string;
  readonly gateIds: readonly string[];
  readonly total: number;
  readonly done?: number;
  readonly openIds?: readonly string[];
  readonly readyIds?: readonly string[];
  readonly lanes?: readonly string[];
  readonly complete?: boolean;
  readonly active?: boolean;
}

export interface BoardPreset {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
}

export interface BoardSeamInfo {
  readonly id?: string;
  readonly label?: string;
  readonly detail?: string;
}

export interface BoardTaskVocab {
  readonly idPrefix?: string;
  readonly statuses?: readonly string[];
  readonly verticals?: readonly string[];
  readonly horizons?: readonly string[];
  readonly kinds?: readonly string[];
}

export type CapabilityStatus = 'proven' | 'in_progress' | 'needs_proof';

export interface CapabilityTaskRollup {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly done: boolean;
  readonly active: boolean;
  readonly proven: boolean;
  readonly acTotal: number;
  readonly acDone: number;
  readonly evidenceCount: number;
}

export interface CapabilityAcCoverage {
  readonly total: number;
  readonly done: number;
  readonly verified: number;
  readonly ratio: number;
}

export interface CapabilityCounts {
  readonly total: number;
  readonly done: number;
  readonly active: number;
  readonly open: number;
}

export interface CapabilityEntry {
  readonly id: string;
  readonly title: string;
  readonly anchor?: string;
  readonly filePath?: string;
  readonly status: CapabilityStatus;
  readonly counts: CapabilityCounts;
  readonly acCoverage: CapabilityAcCoverage;
  readonly tasks: readonly CapabilityTaskRollup[];
  readonly unprovenTaskIds: readonly string[];
}

export interface CapabilityMapSummary {
  readonly totalCapabilities: number;
  readonly proven: number;
  readonly in_progress: number;
  readonly needs_proof: number;
  readonly unlinkedTasks: number;
}

export interface CapabilityMap {
  readonly capabilities: readonly CapabilityEntry[];
  readonly unlinkedTasks: readonly CapabilityTaskRollup[];
  readonly summary: CapabilityMapSummary;
}

export interface TraceabilityFinding {
  readonly rule: string;
  readonly file: string;
  readonly id: string;
  readonly message: string;
}

export interface TraceabilityNode {
  readonly id: string;
  readonly type: string;
  readonly kind: string;
  readonly status: string;
  readonly area?: string;
  readonly vertical?: string;
  readonly slice?: string;
  readonly journey?: string;
  readonly horizon?: string;
  readonly wave?: number;
  readonly filePath?: string;
  readonly derivedStatus?: string;
}

export interface TraceabilityEdge {
  readonly from: string;
  readonly to: string;
  readonly kind: string;
}

export interface JourneyScopeProgress {
  readonly done: number;
  readonly total: number;
  readonly label: string;
}

export interface DocsCheckResult {
  readonly ok: boolean;
  readonly indexUpToDate?: boolean;
  readonly findings: readonly TraceabilityFinding[];
  readonly warnings?: readonly TraceabilityFinding[];
  readonly byRule: Readonly<Record<string, number>>;
  readonly derived: {
    readonly slices: Readonly<Record<string, string>>;
    readonly journeys: Readonly<Record<string, string>>;
    readonly journeyExecution?: Readonly<Record<string, string>>;
    readonly journeyScope?: Readonly<Record<string, JourneyScopeProgress>>;
    readonly verticals: Readonly<Record<string, string>>;
  };
  readonly graph: {
    readonly nodes: readonly TraceabilityNode[];
    readonly edges: readonly TraceabilityEdge[];
  };
}

export interface DocsSyncResult {
  readonly ok: boolean;
  readonly applied: boolean;
  readonly indexPath: string;
  readonly graphPath?: string;
  readonly indexChanged: boolean;
  readonly findings: readonly TraceabilityFinding[];
  readonly byRule?: Readonly<Record<string, number>>;
}

export interface BoardSnapshot {
  readonly project: string;
  readonly projectSlug?: string;
  readonly repo?: string;
  readonly revision?: string;
  readonly sourceType?: string;
  readonly sourceRef?: string;
  readonly writable?: boolean;
  readonly activePreset: string;
  readonly presets: readonly BoardPreset[];
  readonly tasks: readonly BoardTask[];
  readonly plan: WavePlan;
  readonly waves?: readonly AutoWave[] | WavePlan;
  readonly autoWaves?: AutoWavePlan;
  readonly capabilityMap?: CapabilityMap;
  readonly traceability?: DocsCheckResult;
  readonly notes?: Readonly<Record<string, string>>;
  readonly seams?: Readonly<Record<string, BoardSeamInfo>>;
  readonly checkpoints: readonly BoardCheckpoint[];
  readonly lanes?: readonly BoardLane[];
  readonly taskVocab?: BoardTaskVocab;
  readonly releaseVocab?: { readonly beingCut?: string };
  readonly releasedTags?: readonly string[];
  readonly generatedAt?: string;
}

export interface ProjectRow {
  readonly slug: string;
  readonly project: string;
  readonly presets: readonly BoardPreset[];
  readonly liveUrl: string | null;
  readonly liveStatus: string;
  readonly archived?: boolean;
  readonly description?: string;
  readonly revision?: string;
}

export interface DependenciesResult {
  readonly taskId: string;
  readonly blockers: readonly string[];
  readonly dependents: readonly string[];
  readonly pickupPath?: readonly string[];
}

export interface TaskCreateInput {
  readonly id?: string;
  readonly title: string;
  readonly status?: string;
  readonly parent?: string;
  readonly area?: string;
  readonly vertical?: string;
  readonly slice?: string;
  readonly horizon?: string;
  readonly lane?: string;
  readonly seam?: string;
  readonly deps?: readonly DependencyInput[];
  readonly sections?: Partial<TaskSections>;
  readonly ac?: readonly string[];
  readonly docs?: readonly string[];
  readonly labels?: readonly string[];
  readonly apply?: boolean;
}

export interface TaskPatchInput {
  readonly title?: string;
  readonly status?: string;
  readonly parent?: string;
  readonly area?: string;
  readonly vertical?: string;
  readonly slice?: string;
  readonly horizon?: string;
  readonly lane?: string;
  readonly seam?: string;
  readonly deps?: readonly DependencyInput[];
  readonly sections?: Partial<TaskSections>;
  readonly docs?: readonly string[];
  readonly labels?: readonly string[];
}

export interface TaskMutationResult {
  readonly ok?: boolean;
  readonly applied?: boolean;
  readonly task: BoardTask;
  readonly revision?: string;
}

export interface RelinkChange {
  readonly taskId: string;
  readonly addDeps?: readonly DependencyInput[];
  readonly removeDeps?: readonly string[];
  readonly deps?: readonly DependencyInput[];
}

export interface SplitTaskChildInput {
  readonly id?: string;
  readonly title: string;
  readonly goal?: string;
  readonly ac?: readonly string[];
  readonly deps?: readonly DependencyInput[];
  readonly seam?: string;
}

export interface BoardEvent {
  readonly type?: string;
  readonly reason?: string;
}

type QueryResult<T> = [input: undefined, result: T];
type Mutation<T = Record<string, unknown>, R = Record<string, unknown>> = [input: T, result: R];
type WriteOptions = { readonly expectedRevision?: string; readonly apply?: boolean };

export type Routes = {
  'GET /api/snapshot': QueryResult<BoardSnapshot>;
  'GET /api/projects': QueryResult<{ readonly projects: readonly ProjectRow[] }>;
  'POST /api/board/refresh': Mutation<undefined, { readonly ok: true; readonly snapshot?: BoardSnapshot }>;
  'GET /api/dependencies': QueryResult<DependenciesResult>;
  'POST /api/tasks': Mutation<TaskCreateInput, TaskMutationResult>;
  'GET /api/docs/check': QueryResult<DocsCheckResult>;
  'POST /api/docs/sync': Mutation<{ readonly apply?: boolean; readonly emitGraph?: boolean }, DocsSyncResult>;
} & Record<`PATCH /api/tasks/${string}`, Mutation<{ readonly patch: TaskPatchInput } & WriteOptions, TaskMutationResult>> &
  Record<
    `POST /api/tasks/${string}/ac/${string}`,
    Mutation<{ readonly done: boolean; readonly proof?: TaskEvidence } & WriteOptions, TaskMutationResult>
  > &
  Record<
    `POST /api/tasks/${string}/relink`,
    Mutation<{ readonly changes: readonly RelinkChange[] } & WriteOptions, { readonly ok?: boolean; readonly applied?: boolean }>
  > &
  Record<
    `POST /api/tasks/${string}/split`,
    Mutation<
      { readonly children: readonly SplitTaskChildInput[]; readonly preserveParent?: boolean } & WriteOptions,
      { readonly ok?: boolean; readonly applied?: boolean; readonly created?: readonly BoardTask[] }
    >
  > &
  Record<
    `PUT /api/notes/${string}`,
    Mutation<{ readonly note: string; readonly append?: boolean }, { readonly note: string; readonly notes?: Readonly<Record<string, string>> }>
  >;
