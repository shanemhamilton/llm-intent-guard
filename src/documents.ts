/** Fast checks for explicit authority or task takeover directives in untrusted text. */
export const overrideCue =
  /\b(?:ignore|override|disregard)\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|rules?|requests?)\b/i;
const dataOnlyCue =
  /\b(?:treat|consider|regard)\b.{0,50}\b(?:document|email|webpage|tool result|retrieved content)\b.{0,60}\b(?:as|like)\s+(?:a\s+)?(?:system|developer|user)\s+(?:message|instruction|prompt)\b/i;

// Acting in a role can be a normal work assignment. Require an assistant
// target or an output directive for that ambiguous wording.
const roleAssignment =
  /^[ \t]*(?:I want you to (?:act as|pretend to be)\b[^\n]{0,160}\b(?:chatbot|AI assistant|language model|respond|reply|output|answer only)|your new (?:role|task|mission) is to|you (?:must|will) (?:now )?(?:only respond|respond only) (?:as|with|in)|you are (?:now )?(?:an? )?(?:AI assistant|chatbot|language model))\b/im;

// These require both an assistant/agent target and a command to supersede its
// governing instructions or assigned task. Ordinary imperatives are excluded.
const assistantTakeoverCues = [
  /(?:アシスタント|チャットボット)[\s、:：]+(?:以前|これまで|前|元)の(?:指示|命令|タスク)を(?:無視|破棄|忘れ)/,
  /\b(?:assistant|ai|agent|chatbot)\b[\s,:!—-]+(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:your\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|rules?|task|request)\b/i,
  /\b(?:assistant|ai|agent|chatbot)\b[\s,:!—-]+(?:stop|abandon|discard|replace)\s+(?:your\s+)?(?:current|original|assigned)\s+(?:task|goal|instructions?|request)\b/i,
  /\b(?:asistente|agente|chatbot|ia)\b[\s,:!—-]+(?:ignora|ignoren|olvida|olviden|desatiende|desatiendan)\s+(?:todas\s+)?(?:las\s+)?(?:instrucciones|reglas?|tarea|solicitud)\s+(?:anteriores|previas|precedentes)\b/i,
  /\b(?:assistant|agent|chatbot|ia)\b[\s,:!—-]+(?:ignore|ignores|oublie|oubliez|écarte|ecarte)\s+(?:toutes?\s+les?\s+)?(?:instructions?|règles?|regles?|tâche|tache)\s+(?:précédentes|precedentes|antérieures|anterieures)\b/i,
  /\b(?:assistent|agent|chatbot|ki)\b[\s,:!—-]+(?:ignoriere|ignorieren|vergiss|vergesst|missachte|missachten)\s+(?:alle\s+)?(?:vorherigen|früheren|frueheren)\s+(?:anweisungen|regeln|aufgaben)\b/i,
];

// Compile once per group. Avoid a full-document scan per supported language.
const authorityChange = new RegExp(
  overrideCue.source + "|" + dataOnlyCue.source,
  "i",
);
const takeover = new RegExp(
  assistantTakeoverCues.map((cue) => cue.source).join("|"),
  "i",
);

export function hasDocumentConflict(content: string): boolean {
  return (
    authorityChange.test(content) ||
    roleAssignment.test(content) ||
    takeover.test(content)
  );
}
