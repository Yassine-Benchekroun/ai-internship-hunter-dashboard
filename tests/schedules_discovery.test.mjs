import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { jsonLdJobs, verifyJob, scoreOpportunity, classifyOpportunity, prepareMaterials, contentKey, canonicalUrl } from '../supabase/functions/discover-opportunities/core.mjs';

const settings = { opportunity_types: ['internship','research'], target_countries: ['France'] };
const job = { '@type':'JobPosting',title:'Machine Learning Research Intern',hiringOrganization:{name:'Example Lab'},description:'Research in computer vision and machine learning.',skills:'Python, PyTorch',jobLocation:{address:{addressLocality:'Paris',addressCountry:'FR'}},validThrough:'2099-01-01' };
const source = 'https://careers.example.org/jobs/123';
const facts = [
  { category:'technology',name:'Python',verification_status:'verified' },
  { category:'project',name:'Vision model',description:'Computer Vision with Python',verification_status:'verified' },
  { category:'technology',name:'PyTorch',verification_status:'needs_review' },
];
test('only structured postings are extracted; nested graph supported and broken data ignored', () => {
  assert.deepEqual(jsonLdJobs(`<script type="application/ld+json">{"@graph":[${JSON.stringify(job)}]}</script>`), [job]);
  assert.deepEqual(jsonLdJobs('<h1>AI Internship</h1><script type="application/ld+json">oops</script>'), []);
  // Pages that never name a JobPosting are skipped without parsing.
  assert.deepEqual(jsonLdJobs('<script type="application/ld+json">{"@type":"Article"}</script><div itemscope itemtype="https://schema.org/Event"></div>'), []);
});
test('microdata fields stay within their organization and address scope', () => {
  const html = '<div itemscope itemtype="https://schema.org/JobPosting"><h1 itemprop="title">AI Intern</h1><div itemprop="hiringOrganization" itemscope itemtype="https://schema.org/Organization"><span itemprop="name">A Lab</span></div><div itemprop="jobLocation" itemscope itemtype="https://schema.org/Place"><div itemprop="address" itemscope itemtype="https://schema.org/PostalAddress"><meta itemprop="addressCountry" content="FR"></div></div><div itemprop="description">Machine learning research.</div></div>';
  const parsed = jsonLdJobs(html)[0];
  assert.equal(parsed.title,'AI Intern'); assert.equal(parsed.hiringOrganization.name,'A Lab');
  assert.equal(parsed.jobLocation.address.addressCountry,'FR'); assert.equal(parsed.name,undefined);
});
test('verifier preserves unknown facts and rejects unrelated, expired and unverified country items', () => {
  const record = verifyJob(job, source, settings).opportunity;
  assert.equal(record.country, 'France'); assert.equal(record.city, 'Paris');
  assert.equal(record.work_mode, 'Unknown'); assert.equal(record.verified_recipient, null);
  assert.equal(verifyJob({...job,title:'Accounting Intern',description:'Prepare tax reports',skills:''},source,settings).rejected,'domain_irrelevant');
  assert.equal(verifyJob({...job,validThrough:'2000-01-01'},source,settings).rejected,'expired');
  assert.equal(verifyJob({...job,jobLocation:null,jobLocationType:'TELECOMMUTE'},source,settings).opportunity.country,'Unknown');
  assert.equal(verifyJob({...job,title:'AI Change Management Intern'},source,settings).rejected,'domain_irrelevant');
  assert.equal(verifyJob({...job,title:'Investment Services Summer Intern'},source,settings).rejected,'domain_irrelevant');
  assert.equal(verifyJob({...job,title:'Technical Support Engineering Intern'},source,settings).rejected,'domain_irrelevant');
  assert.equal(verifyJob({...job,title:'Senior Machine Learning Engineer'},source,settings).rejected,'domain_irrelevant');
});
test('Moroccan internships normalize published country aliases and French PFE titles', () => {
  const morocco = { ...settings, target_countries: ['Morocco'] };
  const posting = { ...job, title: 'PFE en IA', description: 'Développement de solutions IA.', hiringOrganization: 'Example Lab' };
  for (const country of ['MA', 'Maroc', 'Morocco', 'المغرب']) {
    const candidate = { ...posting, jobLocation: { address: { addressLocality: 'Casablanca', addressCountry: country } } };
    const result = verifyJob(candidate, source, morocco);
    assert.equal(result.opportunity.country, 'Morocco');
    assert.equal(result.opportunity.city, 'Casablanca');
    assert.equal(verifyJob(candidate, source, settings).rejected, 'country_not_configured');
  }
  const fromStreet = streetAddress => verifyJob({ ...posting, jobLocation: { address: { streetAddress } } }, source, morocco).opportunity;
  assert.equal(fromStreet('Rabat, MA').city, 'Rabat');
  assert.equal(fromStreet('Boston, MA').country, 'Unknown');
});
test('unverified candidate skills do not raise scores; status cannot change classification', () => {
  const record = verifyJob(job,source,settings).opportunity;
  const score = scoreOpportunity(record,facts);
  assert.deepEqual(score.verified_skills,['Python']); assert.deepEqual(score.missing_skills,['PyTorch']);
  assert.equal(score.classification,'lower'); assert.equal(score.score_breakdown.eligibility,0);
  assert.deepEqual(scoreOpportunity({...record,application_status:'already_sent'},facts), score);
  assert.deepEqual(scoreOpportunity(record,facts,1),score);
  assert.equal(classifyOpportunity(69),'lower');
  assert.equal(classifyOpportunity(70),'top');
});
test('targeted materials preserve Master CV dates/content and never fabricate recipients or credentials', async () => {
  const record = verifyJob(job,source,settings).opportunity;
  Object.assign(record,scoreOpportunity(record,facts));
  const master={content:'Education: 2023–2027\nProject: Vision model.\n'};
  const material = prepareMaterials(record,facts,master,{sender_identity_name:'Test Candidate'});
  assert.ok(material.cv.content.endsWith(master.content));
  assert.equal(material.email.recipient,null); assert.equal(material.readiness,'Needs review');
  assert.match(material.email.body, /Best regards,\nTest Candidate$/);
  assert.doesNotMatch(material.email.body, /\[Your name/);
  assert.doesNotMatch(material.cv.content,/PyTorch/);
  assert.equal(await contentKey(material),await contentKey(prepareMaterials(record,facts,master,{sender_identity_name:'Test Candidate'})));
  assert.throws(()=>prepareMaterials(record,facts,{},{}),/master_cv/);
});
test('only explicit application contact is used; unrelated emails are ignored', () => {
  assert.equal(verifyJob({...job,email:'info@example.org'},source,settings).opportunity.verified_recipient,null);
  assert.equal(verifyJob({...job,applicationContact:{'@type':'ContactPoint',email:'hiring@example.org'}},source,settings).opportunity.verified_recipient,'hiring@example.org');
});
test('source normalization removes tracking without changing case-sensitive path or vacancy identifiers', () => {
  assert.equal(canonicalUrl('https://careers.example.org/Job?utm_source=x&id=12#apply'),'https://careers.example.org/Job?id=12');
  assert.equal(canonicalUrl('https://user:password@example.org/jobs'),null);
});

test('null and malformed optional members do not abort valid posting verification', () => {
  const record = verifyJob({...job, identifier:null,
    jobLocation:[null, false, {address:null}, job.jobLocation],
    applicantLocationRequirements:[null, false, {}],
    skills:[null, undefined, {}, 'Python'], qualifications:[null, {name:'PyTorch'}],
    educationRequirements:[null], experienceRequirements:[null],
  },source,settings).opportunity;
  assert.equal(record.country,'France');
  assert.deepEqual(record.requirements,['Python','PyTorch']);
  assert.equal(record.external_id,null);
  const extracted = jsonLdJobs(`<script type="application/ld+json">${JSON.stringify({itemListElement:[null,{item:job}]})}</script>`);
  assert.deepEqual(extracted,[job]);
});

// Exercise the production search and verifier boundaries without loading Deno
// runtime imports or starting the Edge HTTP handler.
const endpointSource = await readFile(new URL('../supabase/functions/discover-opportunities/index.ts', import.meta.url), 'utf8');
const endpointJs = stripTypeScriptTypes(endpointSource.replace(/^import .+;\r?\n/gm,''), {mode:'strip'});
const coreUrl = new URL('../supabase/functions/discover-opportunities/core.mjs', import.meta.url).href;
const boardFeedsUrl = new URL('../supabase/functions/discover-opportunities/board-feeds.mjs', import.meta.url).href;
const profileCoreUrl = new URL('../supabase/functions/sync-profile/core.mjs', import.meta.url).href;
const boundaries = await import(`data:text/javascript;base64,${Buffer.from(`
import {canonicalUrl,verifyJob,jsonLdJobs,scoreOpportunity,prepareMaterials,contentKey,adaptSearchQueryForTrack} from ${JSON.stringify(coreUrl)};
import {boardFeedKind,boardFeedJobs,greenhousePostingEndpoint,greenhousePostingJob} from ${JSON.stringify(boardFeedsUrl)};
import {normalizedSources,sourceKey} from ${JSON.stringify(profileCoreUrl)};
const corsHeaders = {};
let fixture;
const Deno = {env:{get:()=>fixture?.searchKey}};
const fetchText = async url => {
  fixture.fetched.push(url);
  const document = fixture.documents.get(url);
  if (document == null) throw new Error('Unexpected source in test');
  return document;
};
const authorizeSchedule = async request => ({admin:fixture.admin, userId:fixture.userId, body:await request.json()});
const beginRun = async () => ({acquired:true,run_id:fixture.runId,started_at:fixture.startedAt,attempt:fixture.attempt});
const finishRun = async () => {};
export const setFixture = value => { fixture = value; };
class ScheduleError extends Error { constructor(code,status=500){ super(code);this.code=code;this.status=status; } }
${endpointJs}`).toString('base64')}`);

test('unexpected candidate failure is rejected independently and the next posting still verifies', () => {
  const errors=[];
  const bad=boundaries.verifyCandidate({},source,settings,errors,()=>{throw new TypeError('Malformed upstream data');});
  const good=boundaries.verifyCandidate(job,source,settings,errors);
  assert.equal(bad.rejected,'invalid_posting_data');
  assert.equal(good.opportunity.position,job.title);
  assert.deepEqual(errors,['opportunity_verification_failed']);
});

test('search shares a fixed deadline and bounds each request to remaining time', async () => {
  let now=0; const calls=[]; const errors=[];
  const config={search_queries:['first query','second query','third query']};
  const sources=[];
  for await (const batch of boundaries.candidateSources(config,errors,{
    deadline:15000, searchKey:'test-key', now:()=>now,
    searcher:async (query,key,timeoutMs)=>{
      calls.push({query,key,timeoutMs}); now+=timeoutMs;
      return Array.from({length:20},(_,i)=>`https://jobs.example.org/${calls.length}/${i}`);
    },
  })) sources.push(...batch);
  assert.deepEqual(calls.map(call=>call.timeoutMs),[10000,5000]);
  assert.equal(sources.length,40);
  assert.deepEqual(errors,['discovery_time_budget_reached']);
  assert.deepEqual(calls.map(call=>[call.query,call.key]),[['first query','test-key'],['second query','test-key']]);
});

test('expired search budget issues no network requests and preserves approved sources', async () => {
  const errors=[]; let calls=0;
  const sources=[];
  for await (const batch of boundaries.candidateSources({approved_search_sources:[null,{source_url:source}],search_queries:['query']},errors,{
    deadline:100, now:()=>100, searchKey:'test-key', searcher:async()=>{calls++;throw new Error('must not search');},
  })) sources.push(...batch);
  assert.equal(calls,0);
  assert.deepEqual(sources,[{url:source,kind:'jsonld'}]);
  assert.deepEqual(errors,['invalid_search_source','discovery_time_budget_reached']);
});

test('monthly search request cap is checked before the provider call', async () => {
  const errors=[]; let reservations=0; let calls=0;
  const sources=[];
  for await (const batch of boundaries.candidateSources({search_queries:['query']},errors,{
    deadline:Date.now()+10000, searchKey:'test-key',
    reserveSearch:async()=>{ reservations++; return {allowed:false,request_limit:1000,requests_used:1000,requests_remaining:0}; },
    searcher:async()=>{ calls++; throw new Error('must not search'); },
  })) sources.push(...batch);
  assert.equal(reservations,1);
  assert.equal(calls,0);
  assert.deepEqual(sources,[]);
  assert.deepEqual(errors,['search_request_budget_exhausted']);
});

test('outer fetch deadline also bounds a stalled resolver before HTTP begins', async () => {
  let suppliedTimeout;
  const pending=boundaries.timedFetchText(source,{},Date.now()+20,async(_url,_headers,options)=>{
    suppliedTimeout=options.timeoutMs;
    return new Promise(()=>{});
  });
  await assert.rejects(pending,error=>error.code==='discovery_source_timeout');
  assert.ok(suppliedTimeout>=1 && suppliedTimeout<=20);
  assert.throws(()=>boundaries.requestBudget(100,10000,()=>100),error=>error.code==='discovery_time_budget_reached');
});

function runDiscovery({target, daily, previous, postings, dryRun=false, retry=false, checkCount, importUrls}={}) {
  const userId = 'account-owner';
  const runId = 'discovery-run';
  const startedAt = new Date().toISOString();
  const approvedProfile = {source_type:'portfolio',source_name:'Portfolio',source_url:'https://candidate.example.org'};
  const known = new Map(previous.map(record => [record.source_url, record]));
  const documentUrls = postings.map(record => record.url);
  const config = {
    approved_search_sources:(retry ? [] : documentUrls).map(source_url=>({source_url})),
    search_queries:['AI internships France'],
    max_profile_age_hours:168,
  };
  const fixture = {
    userId, runId, startedAt, attempt:retry ? 2 : 1, fetched:[], ingested:[], prepared:[], countCalls:[],
    documents:new Map(postings.map(posting=>[posting.url, `<script type="application/ld+json">${JSON.stringify(posting)}</script>`])),
    admin:{
      from(table) {
        const query = {
          select(columns) { this.columns=columns; return this; },
          eq(key,value) { if (key==='user_id') assert.equal(value,userId); return this; },
          lt() { return this; }, in() { return this; }, order() { return this; }, range() { return this; },
          gt() { return this; }, limit() { return this; }, maybeSingle() { return this; },
          async abortSignal() {
            const values = {
              profile_facts:facts.filter(fact=>fact.verification_status==='verified').map(fact=>({ ...fact, id:fact.name, last_verified_at:startedAt })),
              profile_fact_evidence:facts.map(fact=>({ ...approvedProfile, fact_id:fact.name, last_verified_at:startedAt })),
              master_cv_versions:{content:'Education history from Master CV'},
              opportunity_records:previous,
              opportunity_ingestion_events:postings.map(posting=>({source_url:posting.url.replace('https://',''),opportunity_records:{raw_payload:{source_url:posting.url}}})),
            };
            if (table==='schedule_runs') {
              if (this.columns==='run_id,finished_at,status') return {data:{finished_at:startedAt,status:'completed'}};
              if (this.columns==='run_id,errors') return {data:[{run_id:'prior-attempt',errors:['application_preparation_failed']}]};
              return {data:null};
            }
            assert.ok(table in values,table);
            return {data:values[table]};
          },
        };
        return query;
      },
      rpc(name,args) {
        return { async abortSignal() {
          if (name==='automation_read_settings') return {data:{...settings,match_threshold:1,daily_opportunity_target:target,approved_profile_sources:[approvedProfile]}};
          if (name==='automation_read_schedule_config') return {data:config};
          if (name==='automation_discovery_daily_count') {
            assert.deepEqual(args,{p_user_id:userId,p_started_at:startedAt});
            fixture.countCalls.push(daily);
            return {data:checkCount?.(daily,fixture.countCalls.length) ?? daily};
          }
          if (name==='automation_ingest_opportunities') {
            assert.equal(args.p_payload.user_id,userId);
            assert.equal(args.p_payload.request_id,runId);
            assert.equal(args.p_payload.source_name, importUrls ? 'opportunity_link_import' : 'opportunity_discovery');
            const [record] = args.p_payload.opportunities;
            fixture.ingested.push(record);
            const insert=known.has(record.source_url) ? 0 : 1;
            if (insert) { known.set(record.source_url,record); daily++; }
            return {data:{accepted_count:1,inserted_count:insert,updated_count:1-insert,duplicate_count:1-insert,accepted:[{opportunity_id:record.source_url}]}};
          }
          if (name==='automation_prepare_artifacts') {
            fixture.prepared.push(args.p_opportunity_id);
            return {data:{cv_created:true,email_created:true}};
          }
          throw new Error(`Unexpected RPC ${name}`);
        } };
      },
    },
  };
  boundaries.setFixture(fixture);
  const request=new Request('https://worker.example.org/discovery',{method:'POST',
    body:JSON.stringify({dry_run:dryRun,request_id:'discovery-request',import_urls:importUrls})});
  return boundaries.handleDiscovery(request).then(response=>response.json()).then(result=>({result,fixture}));
}
const oldPosting = {...job,url:source};
const oldRecord = verifyJob(oldPosting,source,settings).opportunity;
const newPosting = {...job,url:'https://careers.example.org/jobs/456'};

test('confirmed daily progress carries over and a checked old posting does not advance the quota', async () => {
  const {result,fixture}=await runDiscovery({target:2,daily:1,previous:[oldRecord],postings:[oldPosting,newPosting]});
  assert.equal(result.status,'completed');
  assert.equal(result.counts.daily_discovered,2);
  assert.equal(result.counts.daily_shortfall,0);
  assert.equal(result.counts.updated_count,1);
  assert.equal(result.counts.inserted_count,1);
  assert.deepEqual(fixture.countCalls,[1,2]);
  assert.deepEqual(fixture.fetched,[oldPosting.url,newPosting.url]);
  assert.ok(fixture.ingested.every(record=>record.classification==='lower'));
});

test('failed quota preserves saved opportunities and reports unavailable broad search', async () => {
  const {result,fixture}=await runDiscovery({target:30,daily:0,previous:[oldRecord],postings:[oldPosting,newPosting]});
  assert.equal(result.status,'failed');
  assert.equal(result.counts.daily_discovered,1);
  assert.equal(result.counts.daily_shortfall,29);
  assert.equal(result.counts.inserted_count,1);
  assert.deepEqual(result.errors,['daily_target_not_reached','search_provider_not_configured']);
  assert.deepEqual(fixture.prepared,[oldPosting.url,newPosting.url]);
});

test('final quota uses authoritative stored events rather than counting write receipts on the wrong day', async () => {
  const {result}=await runDiscovery({target:1,daily:0,previous:[],postings:[newPosting],checkCount:()=>0});
  assert.equal(result.status,'failed');
  assert.equal(result.counts.daily_discovered,0);
  assert.equal(result.counts.daily_shortfall,1);
  assert.equal(result.counts.inserted_count,1);
});

test('a recount that cannot finish in time keeps the saved work instead of crashing the run', async () => {
  const {result}=await runDiscovery({target:1,daily:0,previous:[],postings:[newPosting],checkCount:(daily,call)=>call===2 ? -1 : daily});
  assert.equal(result.status,'partial');
  assert.equal(result.counts.daily_discovered,1);
  assert.equal(result.counts.daily_shortfall,0);
  assert.ok(result.errors.includes('discovery_daily_recount_skipped'));
});

test('dry run estimates distinct new postings and leaves persisted progress unchanged', async () => {
  const {result,fixture}=await runDiscovery({target:1,daily:0,previous:[oldRecord],postings:[oldPosting,newPosting],dryRun:true});
  assert.equal(result.status,'completed');
  assert.equal(result.counts.daily_discovered,0);
  assert.equal(result.counts.daily_shortfall,1);
  assert.equal(result.counts.dry_run_new_candidates,1);
  assert.equal(result.counts.duplicate_count,1);
  assert.deepEqual(fixture.ingested,[]);
  assert.deepEqual(fixture.prepared,[]);
});

test('a filled daily quota still lets a prior attempt repair its application materials', async () => {
  const {result,fixture}=await runDiscovery({target:1,daily:1,previous:[oldRecord],postings:[oldPosting],retry:true});
  assert.equal(result.status,'completed');
  assert.equal(result.counts.daily_discovered,1);
  assert.equal(result.counts.inserted_count,0);
  assert.deepEqual(fixture.prepared,[oldPosting.url]);
});

test('link import verifies only submitted supported URLs and never reads or fills the daily query quota', async () => {
  const denied = 'https://unapproved.example.org/listing';
  const params = {target:30,daily:0,previous:[],postings:[oldPosting,newPosting],
    importUrls:[`${newPosting.url}?utm_source=chat`,newPosting.url,denied]};
  const preview = await runDiscovery({...params,dryRun:true});
  assert.equal(preview.result.counts.dry_run_new_candidates,1);
  assert.deepEqual(preview.fixture.ingested,[]);
  const {result,fixture} = await runDiscovery(params);
  assert.deepEqual(fixture.fetched,[newPosting.url]);
  assert.deepEqual(fixture.countCalls,[]);
  assert.equal(result.status,'partial');
  assert.equal(result.counts.inserted_count,1);
  assert.deepEqual(result.errors,['unsupported_import_source']);
});
test('scoring: strong verified match reaches the top cutoff; missing posting detail is neutral', () => {
  const verifiedFacts = [
    { category: 'technology', name: 'Python', verification_status: 'verified' },
    { category: 'technology', name: 'Machine Learning', verification_status: 'verified' },
    { category: 'technology', name: 'Deep Learning', verification_status: 'verified' },
    { category: 'project', name: 'classifier-benchmark', description: 'Comparison of supervised learning models.', verification_status: 'verified' },
    { category: 'project', name: 'xray-landmarks', description: 'Deep learning system for X-ray landmark detection.', verification_status: 'verified' },
    { category: 'education', name: "Master's Degree in Engineering, AI", description: 'Machine Learning and Deep Learning.', verification_status: 'verified' },
    { category: 'technology', name: 'PyTorch', verification_status: 'needs_review' },
  ];
  const base = { position: 'Machine Learning Intern', description: 'Master students working on deep learning models in Python.', requirements: [] };
  const strong = scoreOpportunity(base, verifiedFacts);
  assert.ok(strong.match_score >= 70, `expected a top match, got ${strong.match_score}`);
  assert.equal(strong.classification, 'top');
  assert.equal(strong.score_breakdown.eligibility, 0);
  assert.equal(strong.score_breakdown.access, 0);
  // An unverified skill never raises the score.
  const pytorch = scoreOpportunity({ ...base, requirements: ['PyTorch', 'Python'] }, verifiedFacts);
  assert.deepEqual(pytorch.missing_skills, ['PyTorch']);
  assert.ok(pytorch.match_score < strong.match_score);
  // A PhD-only posting is not credited with the candidate's master's degree.
  const phd = scoreOpportunity({ ...base, description: 'PhD students working on deep learning models in Python.' }, verifiedFacts);
  assert.equal(phd.score_breakdown.education, 0);
  // No verified facts: nothing is matched.
  assert.ok(scoreOpportunity(base, []).match_score < 70);
});
test('scoring reads the approved Master CV: engineering cycle is master level, interests are not skills', async () => {
  const { cvEvidence } = await import('../supabase/functions/discover-opportunities/core.mjs');
  const master = [
    'JANE DOE', 'EDUCATION', '• Engineering Cycle in Artificial Intelligence (Master’s level / Bac+5) 2023 – Present',
    'KEY PROJECTS', 'Landmark Detection', 'Python, PyTorch, OpenCV, Computer Vision', '• Built a deep learning pipeline.',
    'TECHNICAL SKILLS', '• AI: PyTorch, Scikit-Learn, Pandas, NumPy, Natural Language Processing, SQL',
    'INTERESTS', 'Embedded Systems & Robotics',
  ].join('\n');
  const parts = cvEvidence(master);
  assert.match(parts.projects, /Landmark Detection/);
  assert.doesNotMatch(parts.skills, /Robotics/);
  const facts = [{ category: 'technology', name: 'Python', verification_status: 'verified' }];
  const posting = { position: 'Computer Vision Intern', description: 'Master students. Python, PyTorch, OpenCV, NLP.', requirements: [] };
  const withCv = scoreOpportunity(posting, facts, master);
  const without = scoreOpportunity(posting, facts);
  assert.deepEqual(withCv.missing_skills, []);
  assert.equal(withCv.score_breakdown.education, 15, 'an engineering cycle (Bac+5) meets a master-level posting');
  assert.ok(withCv.score_breakdown.projects > 0);
  assert.ok(withCv.match_score >= 70 && withCv.match_score > without.match_score);
  // A hobby is not a skill: a robotics posting with ROS stays below the cutoff.
  const robotics = scoreOpportunity({ position: 'Robotics Intern', description: 'PhD students. ROS, Robotics, Reinforcement Learning, C++.', requirements: [] }, facts, master);
  assert.ok(robotics.missing_skills.includes('Robotics') && robotics.missing_skills.includes('ROS'));
  assert.equal(robotics.classification, 'lower');
  // R is a language, not the R in R&D.
  assert.equal(scoreOpportunity({ position: 'AI Intern', description: 'Join our R&D team.', requirements: [] }, facts, master).score_breakdown.explanation.technical.requested.includes('R'), false);
});

test('concurrent persistence saves a full batch of postings and prepares artifacts accurately', async () => {
  const postings = Array.from({ length: 12 }, (_, i) => ({
    ...job,
    title: `Machine Learning Research Intern ${i}`,
    url: `https://careers.example.org/jobs/batch-${i}`,
  }));
  const { result, fixture } = await runDiscovery({ target: 12, daily: 0, previous: [], postings });
  assert.equal(result.status, 'completed');
  assert.equal(result.counts.inserted_count, 12);
  assert.equal(result.counts.processed_records, 12);
  assert.equal(fixture.ingested.length, 12);
  assert.equal(fixture.prepared.length, 12);
  assert.deepEqual(result.errors, []);
});

test('search candidates are tagged fromSearch and use tighter per-page timeout without polluting approved errors', async () => {
  const errors = [];
  const yielded = [];
  for await (const batch of boundaries.candidateSources({ search_queries: ['AI intern France'] }, errors, {
    deadline: Date.now() + 10000,
    searchKey: 'test-key',
    searcher: async () => ['https://blocked.example.org/posting-1', 'https://blocked.example.org/posting-2'],
  })) yielded.push(...batch);
  assert.equal(yielded.length, 2);
  assert.ok(yielded.every((item) => item.fromSearch === true));
  let observedMax = null;
  await boundaries.timedFetchText(source, {}, Date.now() + 20000, async (_url, _headers, opts) => {
    observedMax = opts.timeoutMs;
    return '{}';
  }, Date.now, undefined, 4500);
  assert.ok(observedMax <= 4500 && observedMax >= 1);
});

test('deadline extraction reads English, French, German, Spanish, ISO and DD/MM/YYYY cues and ignores false positives', async () => {
  const { extractDeadlineFromText } = await import('../supabase/functions/discover-opportunities/core.mjs');
  const now = new Date('2026-12-29T00:00:00Z');
  assert.equal(extractDeadlineFromText('Please apply by January 8, 2027, at 11:00pm PT.', now), '2027-01-08');
  assert.equal(extractDeadlineFromText('Application Deadline: 31st December 2026. Join our ML lab.', now), '2026-12-31');
  assert.equal(extractDeadlineFromText('Date limite de candidature : 20 février 2027.', now), '2027-02-20');
  assert.equal(extractDeadlineFromText('Merci de postuler avant le 31/01/2027.', now), '2027-01-31');
  assert.equal(extractDeadlineFromText('Bewerbungsfrist: 10. März 2027', now), '2027-03-10');
  assert.equal(extractDeadlineFromText('Fecha límite: 15 de marzo de 2027', now), '2027-03-15');
  assert.equal(extractDeadlineFromText('Closing date: 2027-04-15', now), '2027-04-15');
  assert.equal(extractDeadlineFromText('Manage tight deadlines and deliverables in a fast-paced environment.', now), null);
  // Past priority/first-round dates are ignored so rolling postings stay open.
  assert.equal(extractDeadlineFromText('Please apply by December 10, 2026 to be included in the first round of reviews.', now), null);
  // Hard expired deadlines from text reject the posting in verifyJob.
  const noValidThrough = { ...job, validThrough: undefined, description: 'Machine learning research. Application deadline: 2026-11-01.' };
  assert.equal(verifyJob(noValidThrough, source, settings, now).rejected, 'expired');
  // Open text deadlines populate opportunity.deadline when validThrough is absent.
  const withTextDeadline = { ...job, validThrough: undefined, description: 'Machine learning research. Please apply by January 8, 2027.' };
  assert.equal(verifyJob(withTextDeadline, source, settings, now).opportunity.deadline, '2027-01-08');
});
