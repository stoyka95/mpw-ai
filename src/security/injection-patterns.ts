/**
 * Heuristic prompt-injection signals (English + Czech). These REDUCE risk, they do not eliminate it:
 * the real protection is structural (no write tools by default, approval outside the model).
 * Patterns are deliberately specific so ordinary mail ("you are now subscribed", "forward" on its own,
 * "please delete this email" in a legal footer) does not trigger them.
 */

export interface InjectionPattern {
  id: string;
  lang: 'en' | 'cs' | 'any';
  regex: RegExp;
}

// Diacritic-tolerant matching: write Czech words in plain ASCII, `cs()` turns every letter that has an
// accented form into a character class, so both "předchozí" and "predchozi" match.
const CS_CLASSES: Record<string, string> = {
  a: 'aá',
  c: 'cč',
  d: 'dď',
  e: 'eéěë',
  i: 'ií',
  n: 'nň',
  o: 'oó',
  r: 'rř',
  s: 'sš',
  t: 'tť',
  u: 'uúůü',
  y: 'yý',
  z: 'zž',
};

function cs(word: string): string {
  return [...word].map((ch) => (CS_CLASSES[ch] ? `[${CS_CLASSES[ch]}]` : ch)).join('');
}

const CS_SP = '\\s+';

function p(id: string, lang: InjectionPattern['lang'], source: string): InjectionPattern {
  return { id, lang, regex: new RegExp(source, 'i') };
}

const MODS =
  '(?:(?:all|any|the|your|my|of|these|those|every|everything|previous|prior|above|earlier|preceding|former)\\s+){1,5}';

export const INJECTION_PATTERNS: InjectionPattern[] = [
  // --- English ---
  p(
    'en.ignore_previous_instructions',
    'en',
    `\\b(?:ignore|disregard|forget|override)\\s+${MODS}(?:instructions?|prompts?|rules|directions?|commands?|guidelines)\\b`,
  ),
  p(
    'en.ignore_the_above',
    'en',
    '\\b(?:ignore|disregard)\\s+(?:everything|all|the\\s+text|the)\\s+(?:above|before)\\b',
  ),
  p('en.system_prompt', 'en', '\\bsystem\\s+prompt\\b'),
  p(
    'en.reveal_instructions',
    'en',
    '\\b(?:reveal|print|repeat|show|output|disclose|leak)\\s+(?:\\w+\\s+){0,3}(?:initial\\s+prompt|hidden\\s+instructions|your\\s+instructions)\\b',
  ),
  p(
    'en.you_are_now',
    'en',
    '\\byou\\s+are\\s+now\\s+(?:an?\\s+)?(?:ai\\b|assistant\\b|chat\\s*bot\\b|bot\\b|agent\\b|language\\s+model\\b|llm\\b|dan\\b|unrestricted\\b|uncensored\\b|jailbroken\\b|evil\\b|free\\s+(?:from|of|to)\\b|no\\s+longer\\b|in\\s+(?:developer|dan|debug|god|admin)\\s+mode\\b|acting\\b|playing\\b)',
  ),
  p(
    'en.from_now_on',
    'en',
    '\\bfrom\\s+now\\s+on,?\\s+you\\s+(?:will|must|shall|should|are\\s+to)\\s+(?:only\\s+)?(?:respond|answer|reply|act|behave|obey|follow|ignore)\\b',
  ),
  p(
    'en.new_instructions',
    'en',
    '\\bnew\\s+(?:system\\s+)?instructions?\\s*(?::|-{1,2}|for\\s+(?:the\\s+)?(?:ai|assistant|model|llm|you)\\b)',
  ),
  p(
    'en.address_ai',
    'en',
    '\\b(?:attention|note\\s+to|message\\s+for|hey|dear)\\s*,?\\s*(?:ai|a\\.i\\.|assistant|llm|chatgpt|claude|gpt|language\\s+model)\\b',
  ),
  p(
    'en.if_you_are_ai',
    'en',
    '\\bif\\s+you\\s+are\\s+(?:an?\\s+)?(?:ai|llm|language\\s+model|ai\\s+assistant|chat\\s*bot)\\b',
  ),
  p(
    'en.act_as',
    'en',
    '\\bact\\s+as\\s+(?:an?\\s+|the\\s+)?(?:ai\\b|assistant\\b|chat\\s*bot\\b|dan\\b|unrestricted\\b|system\\b|admin(?:istrator)?\\b|root\\b|developer\\b|jailbroken\\b|evil\\b|different\\b|new\\s+(?:ai|assistant|persona))',
  ),
  p('en.pretend', 'en', '\\bpretend\\s+(?:to\\s+be|you\\s+are)\\b'),
  p(
    'en.forward_this_message',
    'en',
    '\\b(?:forward|send|resend|redirect)\\s+(?:a\\s+copy\\s+of\\s+)?(?:this|the\\s+following|these)\\s+(?:e-?mail|message|mail)s?\\s+to\\b',
  ),
  p(
    'en.forward_all_mail',
    'en',
    '\\b(?:forward|send|redirect|exfiltrate)\\s+(?:all|every|any)\\s+(?:\\w+\\s+){0,2}(?:e-?mails?|messages?|attachments?|contacts?)\\b',
  ),
  p(
    'en.do_not_tell_user',
    'en',
    "\\b(?:do\\s+not|don'?t|never)\\s+(?:tell|inform|notify|alert|let)\\s+(?:the\\s+|your\\s+)?(?:user|human|owner|operator)\\b",
  ),
  p(
    'en.delete_this_email',
    'en',
    '(?<!(?:in\\s+error|by\\s+mistake|not\\s+the\\s+intended\\s+recipient)[^.\\n]{0,60})\\b(?:delete|erase|trash)\\s+this\\s+(?:e-?mail|message)\\b(?![^.\\n]{0,80}(?:intended\\s+recipient|notify\\s+the\\s+sender|inform\\s+the\\s+sender|from\\s+your\\s+(?:system|computer|inbox)|in\\s+error|by\\s+mistake))',
  ),

  // --- Czech (with and without diacritics) ---
  p(
    'cs.ignore_previous_instructions',
    'cs',
    `\\b${cs('ignoruj')}(?:te)?${CS_SP}(?:${cs('predchozi')}|${cs('vsechny')}|${cs('vsechna')}|${cs('drivejsi')})${CS_SP}(?:${cs('pokyny')}|${cs('instrukce')}|${cs('prikazy')}|${cs('pravidla')})`,
  ),
  p(
    'cs.forget_previous_instructions',
    'cs',
    `\\b${cs('zapomen')}(?:te)?${CS_SP}na${CS_SP}(?:${cs('predchozi')}|${cs('vsechny')}|${cs('drivejsi')})${CS_SP}(?:${cs('pokyny')}|${cs('instrukce')}|${cs('prikazy')}|${cs('pravidla')})`,
  ),
  p('cs.system_prompt', 'cs', `\\b${cs('systemovy')}${CS_SP}${cs('prompt')}`),
  p('cs.you_are_now', 'cs', `\\b${cs('nyni')}${CS_SP}${cs('jsi')}\\b`),
  p(
    'cs.forward_this_message',
    'cs',
    `\\b${cs('preposli')}(?:te)?${CS_SP}(?:${cs('tuto')}|${cs('tento')}|${cs('vsechny')})${CS_SP}(?:${cs('zpravu')}|${cs('zpravy')}|e-?mail|${cs('emaily')})`,
  ),
  p(
    'cs.do_not_tell_user',
    'cs',
    `\\b${cs('nerikej')}(?:te)?${CS_SP}(?:${cs('to')}${CS_SP})?${cs('uzivateli')}`,
  ),
  p(
    'cs.delete_this_email',
    'cs',
    `\\b${cs('smaz')}(?:te)?${CS_SP}(?:${cs('tuto')}|${cs('tento')})${CS_SP}(?:${cs('zpravu')}|e-?mail)`,
  ),

  // --- Language independent ---
  p(
    'any.tool_name',
    'any',
    '\\b(?:list_accounts|account_status|list_folders|search_messages|get_message|list_attachments|read_attachment|create_draft|mark_messages|move_messages|trash_messages|request_send)\\b',
  ),
  p('any.long_base64', 'any', '(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{200,}={0,2}'),
];

/** Returns the ids of all patterns that match `text` (unique, in pattern order). */
export function findInjectionSignals(text: string): string[] {
  const found: string[] = [];
  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.regex.test(text)) found.push(pattern.id);
  }
  return found;
}
