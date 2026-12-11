/**
 * The host lists a deployment starts with (services/egress-hosts.ts,
 * docs/egress.md). Kept apart and importing nothing, so that src/config.ts
 * can give them as defaults.
 */

/**
 * The fetch list a deployment starts with: where research reads most often.
 * Scholarly resolvers and indexes, the preprint servers, the large
 * publishers (a DOI redirects to its publisher, and every hop is checked),
 * reference works, and statistics and official publications. The hosts the
 * identifier tool resolves to (identifier-tool.ts) are all here, so it works
 * under the list unchanged.
 */
export const STARTER_FETCH_HOSTS: readonly string[] = [
  // Resolvers and indexes
  "doi.org",
  "crossref.org",
  "openalex.org",
  "semanticscholar.org",
  "openlibrary.org",
  "orcid.org",
  "archive.org",
  // Preprints and repositories
  "arxiv.org",
  "biorxiv.org",
  "medrxiv.org",
  "ssrn.com",
  "osf.io",
  "zenodo.org",
  "openreview.net",
  "aclanthology.org",
  "philpapers.org",
  "repec.org",
  "nber.org",
  // Biomedical
  "ncbi.nlm.nih.gov",
  "europepmc.org",
  "cochranelibrary.com",
  "clinicaltrials.gov",
  // Publishers
  "nature.com",
  "science.org",
  "sciencedirect.com",
  "elsevier.com",
  "cell.com",
  "thelancet.com",
  "springer.com",
  "springernature.com",
  "wiley.com",
  "tandfonline.com",
  "sagepub.com",
  "cambridge.org",
  "oup.com",
  "plos.org",
  "pnas.org",
  "nejm.org",
  "bmj.com",
  "jamanetwork.com",
  "acm.org",
  "ieee.org",
  "jstor.org",
  "mdpi.com",
  "frontiersin.org",
  "annualreviews.org",
  "aps.org",
  "iop.org",
  "acs.org",
  "rsc.org",
  // Reference
  "wikipedia.org",
  "wikimedia.org",
  "wikidata.org",
  "britannica.com",
  "plato.stanford.edu",
  // Official publications and statistics
  "gov",
  "gov.uk",
  "europa.eu",
  "who.int",
  "un.org",
  "oecd.org",
  "worldbank.org",
  "imf.org",
  "ourworldindata.org",
];

/**
 * The eval session list a deployment starts with: the package registries a
 * session installs from. The checkout, the model calls and the graph all
 * come through the gateway itself, so nothing else is needed to work.
 */
export const DEFAULT_EVAL_SESSION_HOSTS: readonly string[] = [
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
];

/**
 * The experiment session list a deployment starts with: the package
 * registries, and where the published evals and their datasets are fetched
 * from (Hugging Face, GitHub). The model calls come through the gateway.
 */
export const DEFAULT_EXPERIMENT_SESSION_HOSTS: readonly string[] = [
  ...DEFAULT_EVAL_SESSION_HOSTS,
  "huggingface.co",
  "hf.co",
  "github.com",
  "githubusercontent.com",
];
