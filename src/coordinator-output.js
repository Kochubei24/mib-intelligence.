import { isResearchSourceRelevantToAspect } from "./research-completeness.js";

const CLAIM_TYPES = new Set(["fact","proposal","question","opinion","hypothesis","joke","decision","action","result","bot_statement"]);
const CRITERION_STATUSES = new Set(["supported","partially_supported","not_found","not_checked","conflicting","unsupported","contradicted","uncertain"]);

function cleanText(value, maximum = 700) {
  return String(value ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, maximum);
}
function parseJsonObject(value) {
  const source = String(value ?? "").trim().replace(/^\x60{3}(?:json)?\s*/iu, "").replace(/\s*\x60{3}$/u, "").trim();
  if (!source) return null;
  try { const parsed = JSON.parse(source); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null; }
  catch {
    const first = source.indexOf("{"); const last = source.lastIndexOf("}");
    if (first < 0 || last <= first) return null;
    try { const parsed = JSON.parse(source.slice(first, last + 1)); return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null; }
    catch { return null; }
  }
}
function normalizeEvidenceText(value) {
  return String(value || "").toLocaleLowerCase("ru").replace(/ё/gu, "е").replace(/[\p{P}\p{S}\s]+/gu, "");
}
function quoteMatchesSource(quote, sourceText) {
  const source = normalizeEvidenceText(sourceText);
  const parts = String(quote || "").split(/(?:…|\.{3,})/u).map(normalizeEvidenceText).filter(part => part.length >= 4);
  if (!parts.length) return false;
  if (parts.length === 1) return source.includes(parts[0]);
  let cursor = 0;
  for (const part of parts) { const foundAt = source.indexOf(part, cursor); if (foundAt < 0) return false; cursor = foundAt + part.length; }
  return true;
}
function aspectMapContains(map, messageId, aspectId) {
  const value = map?.get(String(messageId));
  return value instanceof Set ? value.has(String(aspectId)) : Array.isArray(value) && value.map(String).includes(String(aspectId));
}
function authorCitation(source) {
  const senderNote = source.sender_type === "bot" ? " (сообщение бота MIB)" : "";
  return "ID " + String(source.message_id) + ", автор: " + String(source.author || "Автор не установлен") + senderNote;
}
function normalizeClaimSentence(value) {
  const source = cleanText(value, 700).replace(/^[-*+\s]+/u, "").replace(/^["«“]+|["»”]+$/gu, "").trim();
  if (!source || source.length < 12 || /^#{1,6}\s/u.test(source) ||
      /\bID\s*[:#]?\s*\d{1,20}\b/iu.test(source) ||
      /\bавтор(?:\s+сообщения)?\s*[:—-]/iu.test(source)) return "";
  return (source.match(/^.*?(?:[.!?](?=\s|$)|$)/u)?.[0] || source).trim();
}

export function renderCoordinatorDraft({responseText, aspects = [], researchPlan = null, evidenceBank = [], evidenceAspectMap = new Map(), coverage = []} = {}) {
  const parsed = parseJsonObject(responseText);
  if (!parsed || !Array.isArray(parsed.sections)) return {
    valid:false,error:"coordinator_output_not_valid_json",text:"",claims:[],criteriaAudit:[],rejectedClaims:0,rejectedQuotes:0,
  };
  const sourceById = new Map((Array.isArray(evidenceBank) ? evidenceBank : [])
    .filter(source => source?.verified === true && source.message_id != null && !source.text_truncated && String(source.text || "").trim())
    .map(source => [String(source.message_id), {
      ...source,
      sender_type: source.sender_type === "bot" || source.sender_type === "user" ? source.sender_type : "unknown",
    }]));
  const sectionById = new Map(parsed.sections.filter(section => section && typeof section === "object")
    .map(section => [String(section.aspect_id ?? section.aspectId ?? ""), section]));
  const coverageById = new Map((Array.isArray(coverage) ? coverage : []).map(item => [String(item.id), item]));
  const planAspectById = new Map((Array.isArray(researchPlan?.aspects) ? researchPlan.aspects : []).map(item => [String(item.id), item]));
  const claims = []; const rawClaimIdMap = new Map(); const sections = []; const criteriaAudit = []; const notes = [];
  let rejectedClaims = 0; let rejectedQuotes = 0; let invalidSourceReferenceCount = 0;

  for (const aspect of aspects) {
    const section = sectionById.get(String(aspect.id)) || {};
    const renderedClaims = [];
    const seenRawClaimIds = new Set();
    for (const raw of Array.isArray(section.claims) ? section.claims : []) {
      const plainText = normalizeClaimSentence(raw?.text);
      const rawClaimId = cleanText(raw?.claim_id ?? raw?.claimId ?? ("claim_" + (claims.length + 1)), 80);
      if (rawClaimId && seenRawClaimIds.has(rawClaimId)) { rejectedClaims++; continue; }
      if (rawClaimId) seenRawClaimIds.add(rawClaimId);
      const rawType = String(raw?.claim_type ?? raw?.claimType ?? "fact").toLocaleLowerCase("en");
      const claimType = CLAIM_TYPES.has(rawType) ? rawType : "fact";
      const ids = Array.isArray(raw?.source_ids) ? raw.source_ids.map(String) : Array.isArray(raw?.sourceIds) ? raw.sourceIds.map(String) : [];
      const validSources = []; const seen = new Set();
      for (const id of ids) {
        const source = sourceById.get(id);
        if (!source || !aspectMapContains(evidenceAspectMap, id, aspect.id) ||
            !isResearchSourceRelevantToAspect(source, aspect)) {
          invalidSourceReferenceCount++;
          continue;
        }
        // Bot-authored messages are valid evidence about what MIB itself said,
        // but never evidence of a human participant's opinion or proposal.
        if (source.sender_type === "bot" && claimType !== "bot_statement") {
          invalidSourceReferenceCount++;
          continue;
        }
        if (seen.has(id)) continue; seen.add(id); validSources.push(source);
        if (validSources.length >= 5) break;
      }
      if (claimType === "bot_statement" && !validSources.some(source => source.sender_type === "bot")) {
        rejectedClaims++;
        continue;
      }
      if (!plainText || !validSources.length) { rejectedClaims++; continue; }
      const claimId = "C" + (claims.length + 1);
      const quoteSourceId = String(raw?.quote_source_id ?? raw?.quoteSourceId ?? "");
      const quote = cleanText(raw?.quote, 500);
      let verifiedQuote = null;
      if (quote) {
        const source = validSources.find(item => String(item.message_id) === quoteSourceId);
        if (source && quoteMatchesSource(quote, source.text)) verifiedQuote = quote;
        else rejectedQuotes++;
      }
      const quoteSource = verifiedQuote ? validSources.find(item => String(item.message_id) === quoteSourceId) : null;
      const renderedText = plainText.replace(/[.!?]+$/u, "") +
        (verifiedQuote && quoteSource ? " — цитата «" + verifiedQuote + "» (ID " + String(quoteSource.message_id) + ", автор: " + String(quoteSource.author || "Автор не установлен") + ")" : "") +
        " (" + validSources.map(authorCitation).join("; ") + ").";
      claims.push({
        claimId,text:renderedText,plainText,aspectIds:[String(aspect.id)],
        sourceIds:validSources.map(item=>String(item.message_id)),
        verifiedSourceIds:validSources.map(item=>String(item.message_id)),
        traceable:true,traceabilityFailureReason:null,claimType,quote:verifiedQuote,
      });
      renderedClaims.push(renderedText);
      if (rawClaimId) rawClaimIdMap.set(String(aspect.id)+":"+rawClaimId,claimId);
    }

    const planAspect = planAspectById.get(String(aspect.id));
    const criteria = Array.isArray(planAspect?.acceptanceCriteria) ? planAspect.acceptanceCriteria : [];
    const rawChecks = Array.isArray(section.criterion_checks) ? section.criterion_checks :
      Array.isArray(section.criterionChecks) ? section.criterionChecks : [];
    const checks = new Map();
    for (const check of rawChecks) {
      const idx=Number(check?.criterion_index ?? check?.criterionIndex);
      if (Number.isInteger(idx) && idx>=0 && idx<criteria.length && !checks.has(idx)) checks.set(idx,check);
    }
    for(let idx=0;idx<criteria.length;idx++){
      const check=checks.get(idx);
      const requested=String(check?.status || "not_checked").toLocaleLowerCase("en");
      let status=CRITERION_STATUSES.has(requested)?requested:"not_checked";
      const rawLinked=Array.isArray(check?.claim_ids)?check.claim_ids.map(String):Array.isArray(check?.claimIds)?check.claimIds.map(String):[];
      const linked=[...new Set(rawLinked.map(id=>rawClaimIdMap.get(String(aspect.id)+":"+id)).filter(Boolean))];
      const linkedClaims=claims.filter(claim=>linked.includes(claim.claimId));
      const sourceIds=[...new Set(linkedClaims.flatMap(claim=>claim.verifiedSourceIds))];
      if((status==="supported"||status==="partially_supported")&&!linkedClaims.length) status="not_checked";
      if(status==="not_found"&&coverageById.get(String(aspect.id))?.status!=="no_hits") status="not_checked";
      criteriaAudit.push({
        aspectId:String(aspect.id),criterionIndex:idx,criterion:String(criteria[idx]),status,
        claimIds:linked,sourceIds,note:cleanText(check?.note,240),
      });
    }
    const note=cleanText(section.note,500);
    if(note) notes.push({aspectId:String(aspect.id),note});
    sections.push([
      "### ["+String(aspect.id)+"] "+String(aspect.label||aspect.id),
      renderedClaims.length?renderedClaims.map(claim=>"- "+claim).join("\n"):
        "В проверенных источниках пока нет утверждения, которое удалось связать с этим аспектом и его исходными сообщениями.",
    ].join("\n\n"));
  }
  const known=new Set(aspects.map(item=>String(item.id)));
  const overall=Array.isArray(parsed.overall_limitations)?parsed.overall_limitations.map(item=>cleanText(item,220)).filter(Boolean).slice(0,8):[];
  return {
    valid:true,error:null,
    text:sections.join("\n\n"),
    claims,criteriaAudit,notes,overallLimitations:overall,rejectedClaims,rejectedQuotes,invalidSourceReferenceCount,
    missingSectionIds:aspects.map(item=>String(item.id)).filter(id=>!sectionById.has(id)),
    unknownSectionIds:[...sectionById.keys()].filter(id=>id&&!known.has(id)),
  };
}

export function finalizeCoordinatorCriteriaAudit(criteriaAudit = [], semanticAudit = null) {
  const verdicts=new Map((Array.isArray(semanticAudit?.claims)?semanticAudit.claims:[])
    .map(item=>[String(item.claimId??item.claim_id??""),String(item.verdict||"uncertain")]));
  return (Array.isArray(criteriaAudit)?criteriaAudit:[]).map(item=>{
    if(!["supported","partially_supported"].includes(item.status)) return {...item};
    const linked=item.claimIds.map(id=>verdicts.get(String(id))||"unreviewed");
    const supported=linked.filter(value=>value==="supported").length;
    const contradicted=linked.filter(value=>value==="contradicted").length;
    let status=item.status;
    if(!linked.length||linked.some(value=>value==="unreviewed")) status="not_checked";
    else if(supported===linked.length) status="supported";
    else if(supported>0) status="partially_supported";
    else if(contradicted>0) status="conflicting";
    else if(linked.includes("unsupported")) status="unsupported";
    else if(linked.includes("uncertain")) status="uncertain";
    else status="not_checked";
    return {...item,status,semanticVerdicts:linked};
  });
}
