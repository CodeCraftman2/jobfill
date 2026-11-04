/* Starter resume-mapping rules: common entry-level job titles grouped by which kind of resume fits.
 * `kind` is matched to the user's resumes by label (sales / dev); anything unmatched uses the default.
 * Group order matters: the technical groups come first so "Technical Pre-Sales Engineer" goes to the
 * dev resume rather than being caught by a generic sales word. Plain script, exposes JobFillStarterRules. */
(function (root) {
  'use strict';

  const GROUPS = [
    { name: 'Technical pre-sales & implementation', kind: 'dev', titles: [
      'Technical Pre-Sales Engineer', 'Solutions Engineer', 'Implementation Engineer',
      'Technical Account Associate', 'Customer Success Engineer'] },
    { name: 'Technical support & IT', kind: 'dev', titles: [
      'Technical Support Engineer', 'Technical Support Associate', 'Application Support Engineer',
      'Application Support Analyst', 'Product Support Specialist', 'IT Service Desk Analyst',
      'IT Helpdesk Analyst', 'NOC Engineer', 'Production Support Engineer', 'Cloud Support Associate',
      'System Administrator', 'Network Support Engineer', 'Database Support Engineer'] },
    { name: 'Software engineering & QA', kind: 'dev', titles: [
      'Software Engineer Trainee', 'Associate Software Engineer', 'Graduate Engineer Trainee',
      'Java Developer', 'Backend Developer', 'Full Stack Developer', 'React Developer',
      'Frontend Developer', 'Android Developer', 'Python Developer', 'DevOps Engineer', 'QA Engineer',
      'Software Tester', 'Automation Test Engineer', 'SQL Developer', 'Data Analyst'] },
    { name: 'Lead generation & research', kind: 'sales', titles: [
      'Lead Generation Executive', 'Lead Generation Associate', 'Lead Generation Specialist',
      'B2B Research Analyst', 'B2B Lead Researcher', 'Data Research Analyst', 'Data Research Associate',
      'Sales Research Analyst', 'Prospect Research Associate', 'Market Research Associate',
      'Data Mining Executive', 'Data Enrichment Executive'] },
    { name: 'Sales & business development', kind: 'sales', titles: [
      'Sales Development Representative', 'Business Development Representative',
      'Sales Operations Associate', 'CRM Executive', 'Pre-Sales Associate',
      'Associate Solutions Consultant'] },
    { name: 'Customer-facing support & success', kind: 'sales', titles: [
      'Customer Success Associate', 'Customer Support Executive', 'Chat Support Executive',
      'Email Support Executive', 'SaaS Support Associate'] },
    // Generic keyword groups, last so the exact titles above always win. They catch titles
    // such as "Tele Sales Executive" or "Talent Acquisition Intern" that no list can enumerate.
    { name: 'Technical keywords', kind: 'dev', generic: true, titles: [
      'technical support', 'technical specialist', 'developer', 'engineer', 'software', 'devops', 'qa',
      'tester', 'data analyst', 'sql', 'programmer'] },
    { name: 'Business keywords', kind: 'sales', generic: true, titles: [
      'sales', 'business development', 'bdr', 'bde', 'sdr', 'bd', 'customer', 'client', 'recruiter',
      'recruiting', 'recruitment', 'talent acquisition', 'hr', 'marketing', 'social media', 'assistant',
      'growth', 'partnerships', 'operations', 'coordinator', 'onboarding', 'sourcing', 'order management',
      'lead generation', 'research', 'support', 'service'] },
  ];

  const KIND_LABEL = { sales: /sales|lead|business|bd/i, dev: /yagya|dev|engineer|software|tech/i };

  /** The resume that suits a kind of job: matched by label/file name, else the default. */
  function resumeForKind(kind, resumes, defaultId) {
    const hit = resumes.find((r) => KIND_LABEL[kind].test(r.label + ' ' + r.name));
    if (hit) return hit.id;
    const def = resumes.find((r) => r.id === defaultId) || resumes[0];
    return def ? def.id : null;
  }

  /** Rules to append: one per group, skipping groups whose keywords are already present. */
  function buildStarterRules(resumes, existingRules, defaultId) {
    const have = new Set((existingRules || []).map((r) => r.keywords));
    return GROUPS
      .map((g) => ({ keywords: g.titles.join(', '), resumeId: resumeForKind(g.kind, resumes, defaultId) }))
      .filter((r) => r.resumeId && !have.has(r.keywords));
  }

  const api = { GROUPS, buildStarterRules };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.JobFillStarterRules = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
