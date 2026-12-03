import type { ProviderDirectory } from '../../integrations/ens'

// Sample directory for previews (VITE_MOCKS=1). Shaped like the records listProviders reads.
export const providerFixtures: ProviderDirectory = {
  blockNumber: null,
  readAt: 'block',
  source: 'sample',
  providers: [
    {
      resolved: true,
      name: 'embed.providers.probono.eth',
      endpoint: { url: 'https://embed.open-compute.example/v1', protocol: 'openai' },
      models: 'bge-m3, nomic-embed-text-v1.5',
      hederaAccount: '0.0.4901017',
      status: 'active',
      statusReason: null,
      context: 'Embeddings for retrieval and clustering over paper corpora.',
    },
    {
      resolved: false,
      name: 'gpu-batch.providers.probono.eth',
      error: 'The resolver reverted while reading this name.',
    },
    {
      resolved: true,
      name: 'open-models.providers.probono.eth',
      endpoint: { url: 'https://api.open-models.example/v1', protocol: 'openai' },
      models: 'llama-3.3-70b, deepseek-r1',
      hederaAccount: '0.0.4901002',
      status: 'active',
      statusReason: null,
      context: 'Open-weight chat models for literature summaries.',
    },
    {
      resolved: true,
      name: 'protein-fold.providers.probono.eth',
      endpoint: { url: 'https://fold.biocompute.example/v1', protocol: 'http' },
      models: 'esmfold-v1',
      hederaAccount: '0.0.4900988',
      status: 'delisted',
      statusReason: 'Delisted 2 Dec: the endpoint failed 3 health checks in 24 hours.',
      context: null,
    },
    {
      resolved: true,
      name: 'vision.providers.probono.eth',
      endpoint: { url: 'https://vision.uni-cluster.example/v1', protocol: 'openai' },
      models: 'https://vision.uni-cluster.example/models.json',
      hederaAccount: '0.0.4901031',
      status: 'active',
      statusReason: null,
      context: 'Vision-language models for figures and scanned tables.',
    },
  ],
}
