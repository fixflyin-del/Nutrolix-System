// Nutrolix Business Opportunities CMS Defaults, Normalization & Enquiry Validation
// Covers: Partner, Franchise, Distributor, Investor + Per-Section Terms & Conditions + Admin Controls

const OPPORTUNITY_TYPES = ['partner', 'franchise', 'distributor', 'investor'];
const ENQUIRY_STATUSES = ['New', 'Contacted', 'In Discussion', 'Approved', 'Closed'];

function buildDefaultBusinessOpportunitiesConfig() {
  return {
    banner: {
      badge: 'Nutrolix Business & Growth Network',
      title: 'Grow With Nutrolix — India’s Functional Nutrition Brand',
      subtitle: 'Explore transparent Partner, Cloud Kitchen Franchise, Regional Distributor, and early-stage Investor discussions built on real healthy food demand, quality assurance, and ethical business terms.',
      imageUrl: '/assets/nutrolix-business-banner.jpg',
      highlights: [
        'Clean-Label Functional Nutrition Products',
        'Pan-India Logistics & Cloud Kitchen Playbook',
        'Direct Founder-Led Onboarding & Support'
      ]
    },
    contact: {
      whatsappNumber: '919076254354',
      whatsappDisplay: '+91 90762 54354',
      email: 'nutrolix.in@gmail.com',
      whatsappTemplates: {
        partner: 'Hi Nutrolix Team, I am interested in joining as a Nutrolix Partner (Cloud Kitchen / Product Sales / Collaboration / White Label). Please share next steps.',
        franchise: 'Hi Nutrolix Team, I would like to apply for the proposed Nutrolix Cloud Kitchen Franchise (commission-based model). Please share full commercial disclosures and onboarding details.',
        distributor: 'Hi Nutrolix Team, I am interested in becoming a Nutrolix Distributor (up to 40% discount, ₹15,000 MOQ). Please share the wholesale price sheet and distributor terms.',
        investor: 'Hi Nutrolix Team, I would like to schedule an introductory discussion regarding Nutrolix investment proposals and future legal structuring.'
      },
      emailSubjects: {
        partner: 'Partnership Enquiry – Nutrolix Business Opportunities',
        franchise: 'Cloud Kitchen Franchise Application – Nutrolix',
        distributor: 'Distributor Application – Nutrolix Wellness',
        investor: 'Investor Discussion Enquiry – Nutrolix'
      },
      emailBodies: {
        partner: 'Hello Nutrolix Team,\n\nI would like to explore a Partner opportunity with Nutrolix (Cloud Kitchen / Online & Offline Sales / Collaboration / White Label).\n\nName:\nPhone:\nCity:\nPreferred Model:\nMessage:\n',
        franchise: 'Hello Nutrolix Team,\n\nI am interested in applying for the proposed Nutrolix Cloud Kitchen Franchise model and would like to review the complete commission structure, operating responsibilities, and agreement terms before onboarding.\n\nName:\nPhone:\nCity:\nKitchen / Space Availability:\nMessage:\n',
        distributor: 'Hello Nutrolix Team,\n\nI would like to apply to become an authorised Nutrolix Distributor and review the product catalogue, distributor discount tiers, and return/replacement terms.\n\nName:\nPhone:\nCity / Territory:\nBusiness Name:\nMessage:\n',
        investor: 'Hello Nutrolix Team,\n\nI would like to connect for an exploratory discussion regarding Nutrolix’s growth roadmap and proposed investment structures once legal verification and compliance documentation are in place.\n\nName:\nPhone:\nCity:\nProposed Interest Range:\nMessage:\n'
      }
    },
    sections: {
      partner: {
        enabled: true,
        tabLabel: 'Partner',
        title: 'Become a Nutrolix Business Partner',
        tagline: 'Flexible collaboration models for entrepreneurs, cloud kitchen operators, retail sellers, and wellness brands.',
        ctaLabel: 'Join as Partner',
        models: [
          {
            icon: 'fa-kitchen-set',
            title: 'Open a Nutrolix Cloud Kitchen',
            description: 'Launch a hyperlocal Nutrolix healthy meal kitchen in your neighbourhood with standardized recipes, menu engineering, packaging guidance, and ordering integration.'
          },
          {
            icon: 'fa-store',
            title: 'Sell Online & Offline',
            description: 'Retail Nutrolix packaged superfoods, multigrain mixes, and nutrition staples across local health stores, gyms, clinics, marketplaces, and community networks.'
          },
          {
            icon: 'fa-handshake-angle',
            title: 'Business Collaborations',
            description: 'Co-create wellness programmes with gyms, nutritionists, corporate cafeterias, residential communities, and lifestyle brands.'
          },
          {
            icon: 'fa-tags',
            title: 'Nutrolix White Label Products',
            description: 'Build your own wellness brand powered by Nutrolix formulations, FSSAI-compliant sourcing, batch quality controls, and custom packaging support.'
          }
        ],
        benefits: [
          'End-to-end onboarding playbook, product training, and SOP documentation',
          'Access to Nutrolix’s tested functional nutrition catalogue and seasonal launches',
          'Co-branded digital marketing assets, menu creatives, and local launch support',
          'Dedicated partner desk for supply planning, quality assurance, and growth reviews'
        ],
        termsTitle: 'Partner Program — Terms & Conditions',
        termsText: [
          '1. Eligibility: Applicants must be at least 18 years old and hold valid Indian business, identity, and tax/FSSAI registrations applicable to their chosen partnership model (Cloud Kitchen, Retail/Online Resale, Collaboration, or White Label).',
          '2. Scope & Commercial Agreement: Specific margins, territory rights, white-label MOQs, branding permissions, and operational SLAs are governed strictly by a mutually signed written Partner Agreement prior to commencement.',
          '3. Food Safety & Quality Compliance: Partners handling or preparing Nutrolix products must maintain active FSSAI registration/licensing, hygienic storage, FIFO stock rotation, and strict adherence to Nutrolix quality standards.',
          '4. Brand Usage & IP: Nutrolix trademarks, logos, packaging designs, and recipes remain the sole intellectual property of Nutrolix Wellness. White-label partners are responsible for their own brand trademark compliance and regulatory labelling.',
          '5. Payments & Settlement: All product procurement, white-label production runs, or revenue-share settlements follow the payment milestones defined in the executed Partner Agreement. Submitting an enquiry does not create a binding contract or guaranteed territory.',
          '6. Risk & No Guaranteed Income: Business revenue and profitability depend on local demand, execution quality, pricing, and market conditions. Nutrolix does not guarantee fixed sales or profits.',
          '7. Termination & Dispute Resolution: Either party may terminate per notice terms in the signed agreement. All disputes are subject to Indian law and mutually agreed jurisdiction.'
        ].join('\n\n')
      },
      franchise: {
        enabled: true,
        tabLabel: 'Franchise',
        title: 'Proposed Nutrolix Cloud Kitchen Franchise',
        tagline: 'Start with zero upfront franchise fee under a transparent commission-based earning model.',
        ctaLabel: 'Apply for Franchise',
        initialFeeText: '₹0 Initial Franchise Fee',
        commissionSummary: 'Commission-based earning model — exact commission slab, payout cycle, and order fulfilment split are formally disclosed in writing before onboarding.',
        operatingExpensesNote: 'Important Cost Disclosure: While there is no initial franchise fee proposed, the franchise operator is responsible for applicable local operating costs such as kitchen rent/premises, cooking equipment, staff salaries, electricity/utilities, raw ingredients, local licences (including FSSAI), and day-to-day operating expenses as specified in the Franchise Agreement.',
        highlights: [
          {
            icon: 'fa-badge-percent',
            title: 'Zero Initial Franchise Fee (Proposed)',
            description: 'Designed to lower upfront entry barriers so capital can be invested directly into kitchen readiness, hygiene, and service quality.'
          },
          {
            icon: 'fa-chart-line',
            title: 'Commission-Based Earning Model',
            description: 'Earn on fulfilled orders with transparent order-level accounting. Exact commission percentages and settlement timelines are disclosed in full prior to signing.'
          },
          {
            icon: 'fa-clipboard-check',
            title: 'Standardized Kitchen Playbook',
            description: 'Receive Nutrolix recipes, portion standards, packaging guidelines, ingredient specifications, and quality audit checklists.'
          },
          {
            icon: 'fa-file-contract',
            title: 'Full Pre-Onboarding Disclosure',
            description: 'All responsibilities, service-level metrics, operating costs, and commission terms are reviewed and mutually signed before launch.'
          }
        ],
        termsTitle: 'Cloud Kitchen Franchise — Terms & Conditions',
        termsText: [
          '1. Proposed Model Status: The Nutrolix Cloud Kitchen Franchise is a proposed commission-based partnership model. Submission of an application initiates evaluation and commercial discussion only; it does not constitute franchise allotment.',
          '2. No Initial Franchise Fee vs. Operating Expenses: No initial upfront franchise fee is proposed. However, franchise operators must independently fund and manage applicable operating expenses including premises rent/deposit, commercial kitchen equipment, staff wages, electricity, gas, water, raw ingredients, packaging procurement, local municipal permits, and active FSSAI licence as agreed in the Franchise Agreement.',
          '3. Commission & Payout Disclosure: The exact commission structure, aggregator/delivery deductions, GST treatment, and payout cycle will be disclosed transparently in writing and agreed upon before onboarding or any expenditure.',
          '4. Operational Responsibilities: The operator is responsible for timely meal preparation, strict hygiene, recipe accuracy, temperature/packaging compliance, and maintaining customer rating benchmarks.',
          '5. Quality Audits & Brand Standards: Nutrolix reserves the right to inspect kitchen hygiene, ingredient sourcing, and product consistency to protect customer safety and brand trust.',
          '6. Refunds, Penalties & Cancellations: Order-level refunds or deductions arising from incorrect items, poor quality, spoilage, or avoidable delays will be handled strictly as per the mutually signed Franchise Agreement.',
          '7. Risks & Independent Business: Operating a cloud kitchen involves commercial and operational risks. Nutrolix makes no guarantee of minimum daily order volume or assured profit.'
        ].join('\n\n')
      },
      distributor: {
        enabled: true,
        tabLabel: 'Distributor',
        title: 'Become an Authorised Nutrolix Distributor',
        tagline: 'High-margin wholesale distribution backed by marketing assistance and structured stock protection policies.',
        ctaLabel: 'Become a Distributor',
        discountPercent: 40,
        discountLabel: 'Up to 40% Distributor Discount',
        minOrderAmount: 15000,
        minOrderLabel: '₹15,000 Minimum Order Value',
        paymentTermsLabel: '50% Advance + 50% at Agreed Delivery Stage',
        paymentTermsDetail: '50% advance payment upon purchase order confirmation and the remaining 50% balance payable at the agreed delivery stage prior to handover/release as documented on the commercial invoice.',
        benefits: [
          {
            icon: 'fa-bullhorn',
            title: 'Sales & Marketing Assistance',
            description: 'Receive ready-to-use digital catalogues, retail pitch decks, WhatsApp creatives, and territory launch guidance.'
          },
          {
            icon: 'fa-rocket',
            title: 'Product Promotion Support',
            description: 'Co-ordinated promotional campaigns, sampling guidance, and festival/seasonal offer materials to drive retail sell-through.'
          },
          {
            icon: 'fa-rotate-left',
            title: 'Eligible Unsold Stock Return Facility',
            description: 'Structured return/exchange support for eligible unsold stock subject to sealed condition, remaining shelf-life rules, and written approval.'
          },
          {
            icon: 'fa-shield-halved',
            title: 'Damaged / Defective Replacement',
            description: 'Prompt replacement or credit adjustment for verified transit-damaged or manufacturing-defective units reported within the inspection window.'
          }
        ],
        returnPolicySummary: 'Return & Replacement Eligibility (No Unconditional Buyback): Returns are NOT an unconditional buyback guarantee. Eligible unsold stock returns require prior written authorization, unopened factory-sealed packaging with intact MRP/batch labels, clean resaleable condition, and at least 60% remaining shelf life (or minimum 90 days prior to expiry, whichever is stricter), requested within the agreed return window (e.g., 45–60 days from invoice date). Transit-damaged or defective stock must be reported with unboxing photo/video evidence within 48 hours of delivery. Approved claims are settled via stock replacement or credit note (or eligible refund after inspection and applicable logistics/restocking deductions as per signed Distributor Agreement).',
        termsTitle: 'Distributor Program — Terms & Conditions',
        termsText: [
          '1. Eligibility & Onboarding: Distributors must provide valid KYC, GSTIN (where applicable), FSSAI registration/licence for food storage & trade, and verifiable warehouse/distribution capability.',
          '2. Pricing, Discount & Minimum Order: Distributors are eligible for up to 40% margin/discount off MRP (exact slab depends on SKU category, order volume, and territory tier). Minimum initial and repeat wholesale order value is ₹15,000 (excluding applicable taxes/freight unless stated otherwise in writing).',
          '3. Payment Terms: Standard wholesale payment structure is 50% advance payment upon order confirmation and 50% balance at the agreed delivery stage. Dispatch and handover schedules are governed by the confirmed proforma invoice.',
          '4. Marketing & Promotional Support: Sales collateral and promotional assistance are provided as per mutually agreed quarterly plans and do not imply guaranteed secondary retail sales.',
          '5. Eligible Unsold Stock Return Policy (No Unconditional Buyback): Nutrolix does NOT offer unconditional buyback. Unsold stock return requests are considered solely when: (a) written return authorization (RMA) is approved by Nutrolix; (b) products are unopened, factory-sealed, tamper-free, and stored in clean, dry, pest-free conditions; (c) minimum 60% shelf life / at least 90 days prior to Best Before date remains upon receipt at Nutrolix warehouse; and (d) the request is raised within the invoice-specified eligibility window (typically 45–60 days). Short-dated, opened, price-stickered, heat/moisture-damaged, or custom/white-label SKUs are strictly ineligible.',
          '6. Damaged or Defective Stock Replacement: Any transit damage, leakage, short supply, or manufacturing defect must be reported in writing with clear photos/unboxing video within 48 hours of delivery. Verified claims qualify for free replacement or credit note adjustment.',
          '7. Refund & Settlement Timeline: Approved return credits or eligible refunds (net of return freight/inspection deductions where applicable) are processed within 10–15 business days after physical quality inspection at the Nutrolix warehouse.',
          '8. Commercial Risk: Distribution entails standard retail market risk. Territory exclusivity, if any, applies only if explicitly granted in a signed Distributor Agreement.'
        ].join('\n\n')
      },
      investor: {
        enabled: true,
        showProposals: true,
        tabLabel: 'Investor',
        title: 'Investor Discussions & Proposed Equity Structures',
        tagline: 'Exploratory, non-binding discussion framework for strategic investors interested in Nutrolix’s long-term vision.',
        ctaLabel: 'Discuss Investment',
        complianceHeadline: 'Mandatory Legal & Compliance Notice — Unverified Exploratory Proposals Only',
        complianceNotice: 'The investment figures and equity percentages displayed below are unverified, illustrative discussion proposals only. Nutrolix does NOT currently publish a binding equity offer, does NOT activate shareholding allotments online, and will NOT accept any investment payments until legal entity structure (e.g., Private Limited / LLP conversion if applicable), independent valuation, shareholding structure, investor rights, and all applicable Indian corporate & securities laws (Companies Act / SEBI / FEMA compliance) are formally verified by qualified legal counsel. No returns, dividends, or exit outcomes are guaranteed.',
        hiddenProposalsNotice: 'Detailed proposed investment tiers are currently hidden by Nutrolix administration pending formal legal entity & valuation verification. You may still submit an introductory Investor Discussion enquiry below.',
        tiers: [
          { investment: '₹20,000', equity: '5%', note: 'Illustrative discussion tier (unverified)' },
          { investment: '₹40,000', equity: '10%', note: 'Illustrative discussion tier (unverified)' },
          { investment: '₹80,000', equity: '20%', note: 'Illustrative discussion tier (unverified)' },
          { investment: '₹1,00,000', equity: '25%', note: 'Illustrative discussion tier (unverified)' },
          { investment: '₹5,00,000', equity: '50%', note: 'Illustrative discussion tier (unverified)' },
          { investment: '₹10,00,000', equity: '99%', note: 'Illustrative discussion tier (unverified)' }
        ],
        termsTitle: 'Investor Discussions — Legal Disclaimer & Terms & Conditions',
        termsText: [
          '1. Strictly Non-Binding & Exploratory: All figures, proposed equity tables, and business information displayed on this page are preliminary, unverified proposals for private informational discussion only. Nothing on this website constitutes a public offer, prospectus, private placement offer letter, solicitation to invest, or legally binding commitment.',
          '2. No Payments Accepted Online: Nutrolix does not accept investment funds, equity deposits, or share application monies through this website, UPI, PayU, or WhatsApp. Any future capital raise will occur strictly offline/formally only after full legal verification.',
          '3. Legal Entity, Valuation & Regulatory Verification Required: Equity issuance, shareholding ratios, voting rights, dilution terms, and governance rights remain subject to formal entity structuring, independent statutory valuation, board/founder approvals, executed Shareholders Agreement (SHA) / Share Subscription Agreement (SSA), and full compliance with the Companies Act, 2013 and applicable Indian laws.',
          '4. High Investment Risk & No Guaranteed Returns: Early-stage consumer food and nutrition ventures carry substantial commercial, operational, and capital-loss risks. Nutrolix makes zero representation or guarantee of returns, profits, valuation growth, dividends, or liquidity.',
          '5. Independent Due Diligence: Prospective investors must rely solely on their own independent legal, tax, and financial advisors before entering into any future transaction.',
          '6. Confidentiality & Communication: Submitting a "Discuss Investment" enquiry authorizes Nutrolix founders to contact you solely to schedule an introductory conversation and share verified updates once legal structuring is complete.'
        ].join('\n\n')
      }
    },
    updatedAt: ''
  };
}

function cleanStr(val, maxLen = 500, fallback = '') {
  if (val === undefined || val === null) return fallback;
  return String(val).trim().slice(0, maxLen);
}

function cleanSafeImageUrl(raw, fallback = '/assets/nutrolix-business-banner.jpg') {
  const s = String(raw || '').trim();
  if (!s) return fallback;
  if (s.startsWith('/') || s.startsWith('assets/')) return s.slice(0, 600);
  if (/^https?:\/\//i.test(s)) return s.slice(0, 1000);
  if (/^data:image\/(png|jpeg|jpg|webp);base64,/i.test(s) && s.length < 2500000) return s;
  return fallback;
}

function normalizeBusinessOpportunitiesConfig(raw = {}, prev = null) {
  const defaults = buildDefaultBusinessOpportunitiesConfig();
  const base = (prev && typeof prev === 'object') ? prev : defaults;
  const incoming = (raw && typeof raw === 'object') ? raw : {};

  const inBanner = (incoming.banner && typeof incoming.banner === 'object') ? incoming.banner : {};
  const baseBanner = (base.banner && typeof base.banner === 'object') ? base.banner : defaults.banner;

  const inContact = (incoming.contact && typeof incoming.contact === 'object') ? incoming.contact : {};
  const baseContact = (base.contact && typeof base.contact === 'object') ? base.contact : defaults.contact;

  const inSections = (incoming.sections && typeof incoming.sections === 'object') ? incoming.sections : {};
  const baseSections = (base.sections && typeof base.sections === 'object') ? base.sections : defaults.sections;

  const rawWaDigits = String(
    inContact.whatsappNumber !== undefined ? inContact.whatsappNumber : (baseContact.whatsappNumber || defaults.contact.whatsappNumber)
  ).replace(/\D/g, '');
  const cleanWaDigits = rawWaDigits.length >= 10 && rawWaDigits.length <= 15
    ? rawWaDigits
    : defaults.contact.whatsappNumber;

  const cleanEmailRaw = cleanStr(
    inContact.email !== undefined ? inContact.email : (baseContact.email || defaults.contact.email),
    120,
    defaults.contact.email
  );
  const cleanEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmailRaw) ? cleanEmailRaw : defaults.contact.email;

  const normTemplates = (src, baseObj, defObj, maxLen = 400) => {
    const out = {};
    for (const k of OPPORTUNITY_TYPES) {
      out[k] = cleanStr(
        src && src[k] !== undefined ? src[k] : (baseObj && baseObj[k] !== undefined ? baseObj[k] : defObj[k]),
        maxLen,
        defObj[k]
      );
    }
    return out;
  };

  // Normalize Partner
  const inP = inSections.partner || {};
  const bP = baseSections.partner || defaults.sections.partner;
  const dP = defaults.sections.partner;

  // Normalize Franchise
  const inF = inSections.franchise || {};
  const bF = baseSections.franchise || defaults.sections.franchise;
  const dF = defaults.sections.franchise;

  // Normalize Distributor
  const inD = inSections.distributor || {};
  const bD = baseSections.distributor || defaults.sections.distributor;
  const dD = defaults.sections.distributor;

  const distDiscount = Math.max(1, Math.min(80, Number(
    inD.discountPercent !== undefined ? inD.discountPercent : (bD.discountPercent !== undefined ? bD.discountPercent : dD.discountPercent)
  ) || dD.discountPercent));
  const distMinOrder = Math.max(1000, Math.min(10000000, Number(
    inD.minOrderAmount !== undefined ? inD.minOrderAmount : (bD.minOrderAmount !== undefined ? bD.minOrderAmount : dD.minOrderAmount)
  ) || dD.minOrderAmount));

  // Normalize Investor
  const inI = inSections.investor || {};
  const bI = baseSections.investor || defaults.sections.investor;
  const dI = defaults.sections.investor;

  let normTiers = dI.tiers;
  const candidateTiers = Array.isArray(inI.tiers) ? inI.tiers : (Array.isArray(bI.tiers) ? bI.tiers : dI.tiers);
  if (Array.isArray(candidateTiers) && candidateTiers.length > 0) {
    normTiers = candidateTiers.slice(0, 12).map((t) => ({
      investment: cleanStr(t && t.investment, 40, ''),
      equity: cleanStr(t && t.equity, 24, ''),
      note: cleanStr(t && t.note, 140, 'Illustrative discussion tier (unverified)')
    })).filter((t) => t.investment && t.equity);
    if (!normTiers.length) normTiers = dI.tiers;
  }

  return {
    banner: {
      badge: cleanStr(inBanner.badge !== undefined ? inBanner.badge : baseBanner.badge, 120, defaults.banner.badge),
      title: cleanStr(inBanner.title !== undefined ? inBanner.title : baseBanner.title, 180, defaults.banner.title),
      subtitle: cleanStr(inBanner.subtitle !== undefined ? inBanner.subtitle : baseBanner.subtitle, 500, defaults.banner.subtitle),
      imageUrl: cleanSafeImageUrl(inBanner.imageUrl !== undefined ? inBanner.imageUrl : baseBanner.imageUrl, defaults.banner.imageUrl),
      highlights: Array.isArray(inBanner.highlights) && inBanner.highlights.length
        ? inBanner.highlights.slice(0, 6).map((h) => cleanStr(h, 120)).filter(Boolean)
        : (Array.isArray(baseBanner.highlights) && baseBanner.highlights.length ? baseBanner.highlights : defaults.banner.highlights)
    },
    contact: {
      whatsappNumber: cleanWaDigits,
      whatsappDisplay: cleanStr(
        inContact.whatsappDisplay !== undefined ? inContact.whatsappDisplay : (baseContact.whatsappDisplay || '+' + cleanWaDigits),
        32,
        '+' + cleanWaDigits
      ),
      email: cleanEmail,
      whatsappTemplates: normTemplates(inContact.whatsappTemplates, baseContact.whatsappTemplates, defaults.contact.whatsappTemplates, 500),
      emailSubjects: normTemplates(inContact.emailSubjects, baseContact.emailSubjects, defaults.contact.emailSubjects, 180),
      emailBodies: normTemplates(inContact.emailBodies, baseContact.emailBodies, defaults.contact.emailBodies, 1200)
    },
    sections: {
      partner: {
        enabled: inP.enabled !== undefined ? Boolean(inP.enabled) : (bP.enabled !== undefined ? Boolean(bP.enabled) : true),
        tabLabel: cleanStr(inP.tabLabel !== undefined ? inP.tabLabel : bP.tabLabel, 40, dP.tabLabel),
        title: cleanStr(inP.title !== undefined ? inP.title : bP.title, 160, dP.title),
        tagline: cleanStr(inP.tagline !== undefined ? inP.tagline : bP.tagline, 350, dP.tagline),
        ctaLabel: cleanStr(inP.ctaLabel !== undefined ? inP.ctaLabel : bP.ctaLabel, 60, dP.ctaLabel),
        models: Array.isArray(inP.models) && inP.models.length
          ? inP.models.slice(0, 8).map((m, idx) => ({
              icon: cleanStr(m && m.icon, 40, (dP.models[idx] && dP.models[idx].icon) || 'fa-handshake'),
              title: cleanStr(m && m.title, 100, ''),
              description: cleanStr(m && m.description, 400, '')
            })).filter((m) => m.title)
          : (Array.isArray(bP.models) && bP.models.length ? bP.models : dP.models),
        benefits: Array.isArray(inP.benefits) && inP.benefits.length
          ? inP.benefits.slice(0, 10).map((x) => cleanStr(x, 220)).filter(Boolean)
          : (Array.isArray(bP.benefits) && bP.benefits.length ? bP.benefits : dP.benefits),
        termsTitle: cleanStr(inP.termsTitle !== undefined ? inP.termsTitle : bP.termsTitle, 140, dP.termsTitle),
        termsText: cleanStr(inP.termsText !== undefined ? inP.termsText : bP.termsText, 8000, dP.termsText)
      },
      franchise: {
        enabled: inF.enabled !== undefined ? Boolean(inF.enabled) : (bF.enabled !== undefined ? Boolean(bF.enabled) : true),
        tabLabel: cleanStr(inF.tabLabel !== undefined ? inF.tabLabel : bF.tabLabel, 40, dF.tabLabel),
        title: cleanStr(inF.title !== undefined ? inF.title : bF.title, 160, dF.title),
        tagline: cleanStr(inF.tagline !== undefined ? inF.tagline : bF.tagline, 350, dF.tagline),
        ctaLabel: cleanStr(inF.ctaLabel !== undefined ? inF.ctaLabel : bF.ctaLabel, 60, dF.ctaLabel),
        initialFeeText: cleanStr(inF.initialFeeText !== undefined ? inF.initialFeeText : bF.initialFeeText, 120, dF.initialFeeText),
        commissionSummary: cleanStr(inF.commissionSummary !== undefined ? inF.commissionSummary : bF.commissionSummary, 600, dF.commissionSummary),
        operatingExpensesNote: cleanStr(inF.operatingExpensesNote !== undefined ? inF.operatingExpensesNote : bF.operatingExpensesNote, 900, dF.operatingExpensesNote),
        highlights: Array.isArray(inF.highlights) && inF.highlights.length
          ? inF.highlights.slice(0, 8).map((m, idx) => ({
              icon: cleanStr(m && m.icon, 40, (dF.highlights[idx] && dF.highlights[idx].icon) || 'fa-utensils'),
              title: cleanStr(m && m.title, 100, ''),
              description: cleanStr(m && m.description, 400, '')
            })).filter((m) => m.title)
          : (Array.isArray(bF.highlights) && bF.highlights.length ? bF.highlights : dF.highlights),
        termsTitle: cleanStr(inF.termsTitle !== undefined ? inF.termsTitle : bF.termsTitle, 140, dF.termsTitle),
        termsText: cleanStr(inF.termsText !== undefined ? inF.termsText : bF.termsText, 8000, dF.termsText)
      },
      distributor: {
        enabled: inD.enabled !== undefined ? Boolean(inD.enabled) : (bD.enabled !== undefined ? Boolean(bD.enabled) : true),
        tabLabel: cleanStr(inD.tabLabel !== undefined ? inD.tabLabel : bD.tabLabel, 40, dD.tabLabel),
        title: cleanStr(inD.title !== undefined ? inD.title : bD.title, 160, dD.title),
        tagline: cleanStr(inD.tagline !== undefined ? inD.tagline : bD.tagline, 350, dD.tagline),
        ctaLabel: cleanStr(inD.ctaLabel !== undefined ? inD.ctaLabel : bD.ctaLabel, 60, dD.ctaLabel),
        discountPercent: distDiscount,
        discountLabel: cleanStr(
          inD.discountLabel !== undefined ? inD.discountLabel : (bD.discountLabel || `Up to ${distDiscount}% Distributor Discount`),
          100,
          `Up to ${distDiscount}% Distributor Discount`
        ),
        minOrderAmount: distMinOrder,
        minOrderLabel: cleanStr(
          inD.minOrderLabel !== undefined ? inD.minOrderLabel : (bD.minOrderLabel || `₹${distMinOrder.toLocaleString('en-IN')} Minimum Order Value`),
          100,
          `₹${distMinOrder.toLocaleString('en-IN')} Minimum Order Value`
        ),
        paymentTermsLabel: cleanStr(inD.paymentTermsLabel !== undefined ? inD.paymentTermsLabel : bD.paymentTermsLabel, 140, dD.paymentTermsLabel),
        paymentTermsDetail: cleanStr(inD.paymentTermsDetail !== undefined ? inD.paymentTermsDetail : bD.paymentTermsDetail, 500, dD.paymentTermsDetail),
        benefits: Array.isArray(inD.benefits) && inD.benefits.length
          ? inD.benefits.slice(0, 8).map((m, idx) => ({
              icon: cleanStr(m && m.icon, 40, (dD.benefits[idx] && dD.benefits[idx].icon) || 'fa-truck-fast'),
              title: cleanStr(m && m.title, 100, ''),
              description: cleanStr(m && m.description, 400, '')
            })).filter((m) => m.title)
          : (Array.isArray(bD.benefits) && bD.benefits.length ? bD.benefits : dD.benefits),
        returnPolicySummary: cleanStr(inD.returnPolicySummary !== undefined ? inD.returnPolicySummary : bD.returnPolicySummary, 1600, dD.returnPolicySummary),
        termsTitle: cleanStr(inD.termsTitle !== undefined ? inD.termsTitle : bD.termsTitle, 140, dD.termsTitle),
        termsText: cleanStr(inD.termsText !== undefined ? inD.termsText : bD.termsText, 8000, dD.termsText)
      },
      investor: {
        enabled: inI.enabled !== undefined ? Boolean(inI.enabled) : (bI.enabled !== undefined ? Boolean(bI.enabled) : true),
        showProposals: inI.showProposals !== undefined ? Boolean(inI.showProposals) : (bI.showProposals !== undefined ? Boolean(bI.showProposals) : true),
        tabLabel: cleanStr(inI.tabLabel !== undefined ? inI.tabLabel : bI.tabLabel, 40, dI.tabLabel),
        title: cleanStr(inI.title !== undefined ? inI.title : bI.title, 160, dI.title),
        tagline: cleanStr(inI.tagline !== undefined ? inI.tagline : bI.tagline, 350, dI.tagline),
        ctaLabel: cleanStr(inI.ctaLabel !== undefined ? inI.ctaLabel : bI.ctaLabel, 60, dI.ctaLabel),
        complianceHeadline: cleanStr(inI.complianceHeadline !== undefined ? inI.complianceHeadline : bI.complianceHeadline, 180, dI.complianceHeadline),
        complianceNotice: cleanStr(inI.complianceNotice !== undefined ? inI.complianceNotice : bI.complianceNotice, 1400, dI.complianceNotice),
        hiddenProposalsNotice: cleanStr(inI.hiddenProposalsNotice !== undefined ? inI.hiddenProposalsNotice : bI.hiddenProposalsNotice, 500, dI.hiddenProposalsNotice),
        tiers: normTiers,
        termsTitle: cleanStr(inI.termsTitle !== undefined ? inI.termsTitle : bI.termsTitle, 140, dI.termsTitle),
        termsText: cleanStr(inI.termsText !== undefined ? inI.termsText : bI.termsText, 8000, dI.termsText)
      }
    },
    updatedAt: cleanStr(incoming.updatedAt || base.updatedAt, 64, '')
  };
}

function validateBusinessEnquiryPayload(payload = {}) {
  const name = cleanStr(payload.name, 100);
  const rawPhone = String(payload.phone || '').replace(/\D/g, '');
  let phone = rawPhone;
  if (phone.length === 12 && phone.startsWith('91')) phone = phone.slice(2);
  if (phone.length === 11 && phone.startsWith('0')) phone = phone.slice(1);
  const email = cleanStr(payload.email, 120).toLowerCase();
  const city = cleanStr(payload.city, 100);
  const opportunity = cleanStr(payload.opportunity, 30).toLowerCase();
  const message = cleanStr(payload.message, 1500);
  const termsAccepted = payload.termsAccepted === true || payload.termsAccepted === 'true';

  if (name.length < 2) {
    return { valid: false, error: 'Please enter your full name (at least 2 characters).' };
  }
  if (!/^[6-9]\d{9}$/.test(phone)) {
    return { valid: false, error: 'Please enter a valid 10-digit Indian mobile number.' };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { valid: false, error: 'Please enter a valid email address.' };
  }
  if (city.length < 2) {
    return { valid: false, error: 'Please enter your city / location.' };
  }
  if (!OPPORTUNITY_TYPES.includes(opportunity)) {
    return { valid: false, error: 'Please select a valid business opportunity (Partner, Franchise, Distributor, or Investor).' };
  }
  if (message.length < 5) {
    return { valid: false, error: 'Please share a brief message about your background or enquiry (at least 5 characters).' };
  }
  if (!termsAccepted) {
    return { valid: false, error: 'You must read and accept the relevant Terms & Conditions before submitting your application.' };
  }

  return {
    valid: true,
    data: {
      name,
      phone,
      email,
      city,
      opportunity,
      message,
      termsAccepted: true
    }
  };
}

module.exports = {
  OPPORTUNITY_TYPES,
  ENQUIRY_STATUSES,
  buildDefaultBusinessOpportunitiesConfig,
  normalizeBusinessOpportunitiesConfig,
  validateBusinessEnquiryPayload
};
