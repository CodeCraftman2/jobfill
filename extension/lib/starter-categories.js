/* Default resume categories: friendly, named groups of job titles the user can edit.
 * Each category maps to ONE mapping rule ({ category, keywords, resumeId }); the matcher only
 * reads keywords + resumeId, so the category name is just a label the dashboard shows.
 * `kind` picks a sensible resume for the category by the resume's label/file name, else the default.
 * Plain script; exposes globalThis.JobFillStarterCategories and module.exports for node tests. */
(function (root) {
  'use strict';

  const CATEGORIES = [
    { name: 'Technical / IT', kind: 'dev', titles: [
      'Software Engineer', 'Backend Developer', 'Frontend Developer', 'Full Stack Developer',
      'Java Developer', 'Python Developer', 'React Developer', 'Node.js Developer', 'Android Developer',
      'DevOps Engineer', 'QA Engineer', 'Software Tester', 'Automation Test Engineer', 'SQL Developer',
      'Data Analyst', 'System Administrator', 'Cloud Engineer', 'Technical Support Engineer'] },
    { name: 'Sales & Business Development', kind: 'sales', titles: [
      'Sales Executive', 'Sales Associate', 'Business Development Associate', 'Business Development Executive',
      'Sales Development Representative', 'SDR', 'BDR', 'Inside Sales Executive', 'Lead Generation Executive',
      'Account Manager', 'Account Executive', 'Pre-Sales Associate', 'CRM Executive', 'Telesales Executive'] },
    { name: 'BPO / Customer Support', kind: 'bpo', titles: [
      'Customer Support Executive', 'Customer Support Associate', 'Customer Service Representative',
      'Chat Support Executive', 'Email Support Executive', 'Voice Process Associate', 'Non-Voice Process Associate',
      'Call Center Executive', 'Technical Support Associate', 'Help Desk Analyst', 'Customer Success Associate',
      'Process Associate'] },
    { name: 'Design', kind: 'design', titles: [
      'Graphic Designer', 'UI Designer', 'UX Designer', 'UI/UX Designer', 'Product Designer', 'Visual Designer',
      'Web Designer', 'Motion Designer', 'Brand Designer', 'Figma Designer', 'Illustrator', 'Video Editor'] },
    { name: 'Operations & Admin', kind: 'ops', titles: [
      'Operations Associate', 'Operations Executive', 'Executive Assistant', 'Virtual Assistant',
      'Project Coordinator', 'Back Office Executive', 'Data Entry Operator', 'Office Administrator',
      'Administrative Assistant', 'Logistics Coordinator'] },
    { name: 'Marketing', kind: 'marketing', titles: [
      'Digital Marketing Executive', 'SEO Specialist', 'SEO Executive', 'Social Media Manager',
      'Social Media Executive', 'Content Writer', 'Copywriter', 'Performance Marketing Executive',
      'Brand Executive', 'Marketing Associate', 'Email Marketing Executive'] },
    { name: 'Data & Research', kind: 'data', titles: [
      'Data Research Analyst', 'Market Research Associate', 'Business Analyst', 'Research Associate',
      'Data Mining Executive', 'Data Enrichment Executive', 'Data Entry Analyst', 'Survey Analyst'] },
  ];

  // Match a category's kind to one of the user's resumes by its label / file name.
  const KIND_LABEL = {
    dev: /dev|engineer|software|tech|\bit\b|programmer|coder/i,
    sales: /sales|business|\bbd\b|lead|revenue/i,
    bpo: /bpo|support|customer|voice|call|service|\bcs\b/i,
    design: /design|\bux\b|\bui\b|graphic|visual|figma|creative/i,
    ops: /operation|admin|assistant|coordinator|back ?office/i,
    marketing: /marketing|seo|content|social|brand|growth/i,
    data: /data|research|analyst/i,
  };

  /** The resume that suits a category's kind: matched by label/file name, else the default / first. */
  function resumeForKind(kind, resumes, defaultId) {
    const re = KIND_LABEL[kind];
    const hit = re && resumes.find((r) => re.test((r.label || '') + ' ' + (r.name || '')));
    if (hit) return hit.id;
    const def = resumes.find((r) => r.id === defaultId) || resumes[0];
    return def ? def.id : null;
  }

  /** Default categories as rules, dropping any whose name is already in the user's list. */
  function buildStarterCategories(resumes, existingRules, defaultId) {
    const have = new Set((existingRules || []).map((r) => String(r.category || '').toLowerCase().trim()).filter(Boolean));
    return CATEGORIES
      .map((c) => ({ category: c.name, keywords: c.titles.join(', '), resumeId: resumeForKind(c.kind, resumes, defaultId) }))
      .filter((c) => c.resumeId && !have.has(c.category.toLowerCase()));
  }

  const api = { CATEGORIES, buildStarterCategories };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.JobFillStarterCategories = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
