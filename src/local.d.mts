/** Start one offline worker with trusted paths. Call close() at shutdown. */
export declare function createLocalClassifier(options: {
  readonly snapshot: string;
  /** Python with torch and transformers installed. Defaults to python3. */
  readonly python?: string;
  /** Optional document_head.py JSON. Adds reviews and may increase false positives. */
  readonly head?: string;
}): Promise<{
  readonly classifyDocuments: NonNullable<
    import("../dist/types.js").GuardOptions["classifyDocuments"]
  >;
  readonly close: () => Promise<void>;
}>;

/** Use a separate offline MLX worker for each trust boundary. Call close() at shutdown. */
export declare function createLocalJudge(options: {
  readonly snapshot: string;
  /** Python with mlx-lm installed. Defaults to python3. */
  readonly python?: string;
  /** Opt in to caching the application-owned policy prefix. Defaults to false. */
  readonly cachePrefix?: boolean;
}): Promise<{
  readonly judge: import("../dist/index.js").StructuredJudge;
  /** Prime the enabled cache for the application-owned policy before serving requests. */
  readonly warmup: (
    policy: import("../dist/index.js").MissionPolicy,
  ) => Promise<void>;
  readonly close: () => Promise<void>;
}>;
