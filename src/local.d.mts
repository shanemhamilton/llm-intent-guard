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
