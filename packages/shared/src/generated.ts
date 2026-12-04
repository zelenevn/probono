export const messageTypes = [
  'audit.result',
  'grant.closed',
  'grant.funding',
  'grant.request',
  'grant.result',
  'policy.decision',
  'provider.delisted',
  'treasury.decision',
  'treasury.swap',
  'usage.receipt',
] as const

export type AuditResult = {
  v: 1
  type: 'audit.result'
  txId: string
  provider: string
  verdict: 'pass' | 'fail'
  method: string
}

export type GrantClosed = {
  v: 1
  type: 'grant.closed'
  grantId: string
  spent: string
  refunds: Array<{
    to: string
    amount: string
    txId: string
  }>
}

export type GrantFunding = {
  v: 1
  type: 'grant.funding'
  grantId: string
  donor: string
  amount: string
  txId: string
  checks: {
    labName: boolean
    accountKey: boolean
    providers: boolean
    budget: boolean
    mandate: boolean
  }
}

export type GrantRequest = {
  v: 1
  type: 'grant.request'
  grantId: string
  lab: string
  title: string
  specUri: string
  specHash: string
  plan: Array<{
    provider: string
    model: string
    calls: number
    unitPrice: string
  }>
  budget: string
  fundBy: number
  spendBy: number
  account: string
}

export type GrantResult = {
  v: 1
  type: 'grant.result'
  grantId: string
  resultUri: string
  resultHash: string
}

export type PolicyDecision = {
  v: 1
  type: 'policy.decision'
  grantId: string
  provider: string
  resolvedAccount?: string
  ensBlock?: number
  amount: string
  approved: boolean
  txId?: string
  reason?: string
}

export type ProviderDelisted = {
  v: 1
  type: 'provider.delisted'
  provider: string
  reason: string
}

export type TreasuryDecision = {
  v: 1
  type: 'treasury.decision'
  decisionId: string
  donor: string
  policyHash: string
  inputsHash: string
  quote: {
    hbarIn: string
    usdcOut: string
    at: number
  }
  slippageLimit: number
  action: 'full' | 'partial' | 'wait' | 'skip'
  amount: string
  reason: string
  verdict: 'approved' | 'rejected'
  failedRule?: string
}

export type TreasurySwap = {
  v: 1
  type: 'treasury.swap'
  decisionId: string
  hbarIn: string
  usdcOut: string
  minOut: string
  txId: string
}

export type UsageReceipt = {
  v: 1
  type: 'usage.receipt'
  grantId?: string
  provider: string
  txId: string
  model: string
  modelHash: string
  seed: number
  tokensIn: number
  tokensOut: number
  amount: string
  reqHash: string
  resHash: string
}

export type Message =
  | AuditResult
  | GrantClosed
  | GrantFunding
  | GrantRequest
  | GrantResult
  | PolicyDecision
  | ProviderDelisted
  | TreasuryDecision
  | TreasurySwap
  | UsageReceipt

export type MessageByType = {
  'audit.result': AuditResult
  'grant.closed': GrantClosed
  'grant.funding': GrantFunding
  'grant.request': GrantRequest
  'grant.result': GrantResult
  'policy.decision': PolicyDecision
  'provider.delisted': ProviderDelisted
  'treasury.decision': TreasuryDecision
  'treasury.swap': TreasurySwap
  'usage.receipt': UsageReceipt
}

export const defsSchema = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://probono.invalid/schemas/defs.json",
  "$defs": {
    "version": {
      "const": 1
    },
    "amount": {
      "type": "string",
      "pattern": "^(0|[1-9][0-9]{0,18})$"
    },
    "time": {
      "type": "integer",
      "minimum": 0,
      "maximum": 9007199254740991
    },
    "count": {
      "type": "integer",
      "minimum": 0,
      "maximum": 9007199254740991
    },
    "hash": {
      "type": "string",
      "pattern": "^[0-9a-f]{64}$"
    },
    "account": {
      "type": "string",
      "pattern": "^0\\.0\\.[1-9][0-9]*$"
    },
    "agentName": {
      "type": "string",
      "maxLength": 80,
      "pattern": "^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+eth$"
    },
    "txId": {
      "type": "string",
      "pattern": "^0\\.0\\.[1-9][0-9]*-[0-9]{1,19}-[0-9]{9}$"
    },
    "id": {
      "type": "string",
      "pattern": "^[a-z0-9-]{4,40}$"
    },
    "uri": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200
    }
  }
}

export const inferenceRequestSchema = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://probono.invalid/schemas/inference-request.json",
  "type": "object",
  "additionalProperties": false,
  "required": [
    "model",
    "template",
    "messages",
    "seed",
    "temperature",
    "maxTokens"
  ],
  "properties": {
    "model": {
      "type": "string"
    },
    "template": {
      "type": "string"
    },
    "messages": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "role",
          "content"
        ],
        "properties": {
          "role": {
            "type": "string"
          },
          "content": {
            "type": "string"
          }
        }
      }
    },
    "seed": {
      "$ref": "defs.json#/$defs/count"
    },
    "temperature": {
      "const": 0
    },
    "maxTokens": {
      "$ref": "defs.json#/$defs/count"
    }
  }
}

export const configSchema = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://probono.invalid/schemas/config.json",
  "type": "object",
  "additionalProperties": false,
  "required": [
    "network",
    "mirrorNodeUrl",
    "topics",
    "usdc",
    "facilitator",
    "ens"
  ],
  "properties": {
    "network": {
      "const": "testnet"
    },
    "mirrorNodeUrl": {
      "type": "string",
      "pattern": "^https://[^/]+$"
    },
    "topics": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "requests",
        "receipts"
      ],
      "properties": {
        "requests": {
          "$ref": "#/$defs/topic"
        },
        "receipts": {
          "$ref": "#/$defs/topic"
        }
      }
    },
    "usdc": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "tokenId",
        "decimals"
      ],
      "properties": {
        "tokenId": {
          "$ref": "defs.json#/$defs/account"
        },
        "decimals": {
          "type": "integer",
          "minimum": 0,
          "maximum": 18
        }
      }
    },
    "facilitator": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "url",
        "feePayer"
      ],
      "properties": {
        "url": {
          "type": "string",
          "pattern": "^https://[^/]+$"
        },
        "feePayer": {
          "$ref": "defs.json#/$defs/account"
        }
      }
    },
    "ens": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "chainId",
        "parent",
        "operator",
        "namespaces",
        "indexKey",
        "endpointProtocols"
      ],
      "properties": {
        "chainId": {
          "const": 11155111
        },
        "parent": {
          "type": "string",
          "pattern": "^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+eth$"
        },
        "operator": {
          "type": "string",
          "pattern": "^0x[0-9a-fA-F]{40}$"
        },
        "namespaces": {
          "type": "array",
          "minItems": 1,
          "uniqueItems": true,
          "items": {
            "$ref": "#/$defs/label"
          }
        },
        "indexKey": {
          "type": "string",
          "minLength": 1
        },
        "endpointProtocols": {
          "type": "array",
          "minItems": 1,
          "uniqueItems": true,
          "items": {
            "$ref": "#/$defs/label"
          }
        }
      }
    }
  },
  "$defs": {
    "label": {
      "type": "string",
      "pattern": "^[a-z0-9]([a-z0-9-]*[a-z0-9])?$"
    },
    "topic": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "id",
        "memo"
      ],
      "properties": {
        "id": {
          "anyOf": [
            {
              "const": ""
            },
            {
              "$ref": "defs.json#/$defs/account"
            }
          ]
        },
        "memo": {
          "type": "string",
          "pattern": "^probono:[a-z]+:v[0-9]+$"
        }
      }
    }
  }
}

export const messageSchemas = {
  'audit.result': {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "$id": "https://probono.invalid/schemas/messages/audit.result.json",
    "type": "object",
    "additionalProperties": false,
    "required": [
      "v",
      "type",
      "txId",
      "provider",
      "verdict",
      "method"
    ],
    "properties": {
      "v": {
        "$ref": "../defs.json#/$defs/version"
      },
      "type": {
        "const": "audit.result"
      },
      "txId": {
        "$ref": "../defs.json#/$defs/txId"
      },
      "provider": {
        "$ref": "../defs.json#/$defs/agentName"
      },
      "verdict": {
        "enum": [
          "pass",
          "fail"
        ]
      },
      "method": {
        "type": "string",
        "minLength": 1
      }
    }
  },
  'grant.closed': {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "$id": "https://probono.invalid/schemas/messages/grant.closed.json",
    "type": "object",
    "additionalProperties": false,
    "required": [
      "v",
      "type",
      "grantId",
      "spent",
      "refunds"
    ],
    "properties": {
      "v": {
        "$ref": "../defs.json#/$defs/version"
      },
      "type": {
        "const": "grant.closed"
      },
      "grantId": {
        "$ref": "../defs.json#/$defs/id"
      },
      "spent": {
        "$ref": "../defs.json#/$defs/amount"
      },
      "refunds": {
        "type": "array",
        "items": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "to",
            "amount",
            "txId"
          ],
          "properties": {
            "to": {
              "$ref": "../defs.json#/$defs/account"
            },
            "amount": {
              "$ref": "../defs.json#/$defs/amount"
            },
            "txId": {
              "$ref": "../defs.json#/$defs/txId"
            }
          }
        }
      }
    }
  },
  'grant.funding': {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "$id": "https://probono.invalid/schemas/messages/grant.funding.json",
    "type": "object",
    "additionalProperties": false,
    "required": [
      "v",
      "type",
      "grantId",
      "donor",
      "amount",
      "txId",
      "checks"
    ],
    "properties": {
      "v": {
        "$ref": "../defs.json#/$defs/version"
      },
      "type": {
        "const": "grant.funding"
      },
      "grantId": {
        "$ref": "../defs.json#/$defs/id"
      },
      "donor": {
        "$ref": "../defs.json#/$defs/agentName"
      },
      "amount": {
        "$ref": "../defs.json#/$defs/amount"
      },
      "txId": {
        "$ref": "../defs.json#/$defs/txId"
      },
      "checks": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "labName",
          "accountKey",
          "providers",
          "budget",
          "mandate"
        ],
        "properties": {
          "labName": {
            "type": "boolean"
          },
          "accountKey": {
            "type": "boolean"
          },
          "providers": {
            "type": "boolean"
          },
          "budget": {
            "type": "boolean"
          },
          "mandate": {
            "type": "boolean"
          }
        }
      }
    }
  },
  'grant.request': {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "$id": "https://probono.invalid/schemas/messages/grant.request.json",
    "type": "object",
    "additionalProperties": false,
    "required": [
      "v",
      "type",
      "grantId",
      "lab",
      "title",
      "specUri",
      "specHash",
      "plan",
      "budget",
      "fundBy",
      "spendBy",
      "account"
    ],
    "properties": {
      "v": {
        "$ref": "../defs.json#/$defs/version"
      },
      "type": {
        "const": "grant.request"
      },
      "grantId": {
        "$ref": "../defs.json#/$defs/id"
      },
      "lab": {
        "$ref": "../defs.json#/$defs/agentName"
      },
      "title": {
        "type": "string",
        "minLength": 1,
        "maxLength": 80
      },
      "specUri": {
        "$ref": "../defs.json#/$defs/uri"
      },
      "specHash": {
        "$ref": "../defs.json#/$defs/hash"
      },
      "plan": {
        "type": "array",
        "minItems": 1,
        "maxItems": 4,
        "items": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "provider",
            "model",
            "calls",
            "unitPrice"
          ],
          "properties": {
            "provider": {
              "$ref": "../defs.json#/$defs/agentName"
            },
            "model": {
              "type": "string",
              "minLength": 1,
              "maxLength": 64
            },
            "calls": {
              "type": "integer",
              "minimum": 1,
              "maximum": 9007199254740991
            },
            "unitPrice": {
              "$ref": "../defs.json#/$defs/amount"
            }
          }
        }
      },
      "budget": {
        "$ref": "../defs.json#/$defs/amount"
      },
      "fundBy": {
        "$ref": "../defs.json#/$defs/time"
      },
      "spendBy": {
        "$ref": "../defs.json#/$defs/time"
      },
      "account": {
        "$ref": "../defs.json#/$defs/account"
      }
    }
  },
  'grant.result': {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "$id": "https://probono.invalid/schemas/messages/grant.result.json",
    "type": "object",
    "additionalProperties": false,
    "required": [
      "v",
      "type",
      "grantId",
      "resultUri",
      "resultHash"
    ],
    "properties": {
      "v": {
        "$ref": "../defs.json#/$defs/version"
      },
      "type": {
        "const": "grant.result"
      },
      "grantId": {
        "$ref": "../defs.json#/$defs/id"
      },
      "resultUri": {
        "$ref": "../defs.json#/$defs/uri"
      },
      "resultHash": {
        "$ref": "../defs.json#/$defs/hash"
      }
    }
  },
  'policy.decision': {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "$id": "https://probono.invalid/schemas/messages/policy.decision.json",
    "type": "object",
    "additionalProperties": false,
    "required": [
      "v",
      "type",
      "grantId",
      "provider",
      "amount",
      "approved"
    ],
    "properties": {
      "v": {
        "$ref": "../defs.json#/$defs/version"
      },
      "type": {
        "const": "policy.decision"
      },
      "grantId": {
        "$ref": "../defs.json#/$defs/id"
      },
      "provider": {
        "$ref": "../defs.json#/$defs/agentName"
      },
      "resolvedAccount": {
        "$ref": "../defs.json#/$defs/account"
      },
      "ensBlock": {
        "$ref": "../defs.json#/$defs/count"
      },
      "amount": {
        "$ref": "../defs.json#/$defs/amount"
      },
      "approved": {
        "type": "boolean"
      },
      "txId": {
        "$ref": "../defs.json#/$defs/txId"
      },
      "reason": {
        "type": "string",
        "minLength": 1,
        "maxLength": 120
      }
    },
    "dependentRequired": {
      "resolvedAccount": [
        "ensBlock"
      ]
    },
    "if": {
      "required": [
        "approved"
      ],
      "properties": {
        "approved": {
          "const": true
        }
      }
    },
    "then": {
      "required": [
        "txId"
      ],
      "not": {
        "required": [
          "reason"
        ]
      }
    },
    "else": {
      "required": [
        "reason"
      ],
      "not": {
        "required": [
          "txId"
        ]
      }
    }
  },
  'provider.delisted': {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "$id": "https://probono.invalid/schemas/messages/provider.delisted.json",
    "type": "object",
    "additionalProperties": false,
    "required": [
      "v",
      "type",
      "provider",
      "reason"
    ],
    "properties": {
      "v": {
        "$ref": "../defs.json#/$defs/version"
      },
      "type": {
        "const": "provider.delisted"
      },
      "provider": {
        "$ref": "../defs.json#/$defs/agentName"
      },
      "reason": {
        "type": "string",
        "minLength": 1,
        "maxLength": 120
      }
    }
  },
  'treasury.decision': {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "$id": "https://probono.invalid/schemas/messages/treasury.decision.json",
    "type": "object",
    "additionalProperties": false,
    "required": [
      "v",
      "type",
      "decisionId",
      "donor",
      "policyHash",
      "inputsHash",
      "quote",
      "slippageLimit",
      "action",
      "amount",
      "reason",
      "verdict"
    ],
    "properties": {
      "v": {
        "$ref": "../defs.json#/$defs/version"
      },
      "type": {
        "const": "treasury.decision"
      },
      "decisionId": {
        "$ref": "../defs.json#/$defs/id"
      },
      "donor": {
        "$ref": "../defs.json#/$defs/agentName"
      },
      "policyHash": {
        "$ref": "../defs.json#/$defs/hash"
      },
      "inputsHash": {
        "$ref": "../defs.json#/$defs/hash"
      },
      "quote": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "hbarIn",
          "usdcOut",
          "at"
        ],
        "properties": {
          "hbarIn": {
            "$ref": "../defs.json#/$defs/amount"
          },
          "usdcOut": {
            "$ref": "../defs.json#/$defs/amount"
          },
          "at": {
            "$ref": "../defs.json#/$defs/time"
          }
        }
      },
      "slippageLimit": {
        "type": "integer",
        "minimum": 0,
        "maximum": 10000
      },
      "action": {
        "enum": [
          "full",
          "partial",
          "wait",
          "skip"
        ]
      },
      "amount": {
        "$ref": "../defs.json#/$defs/amount"
      },
      "reason": {
        "type": "string",
        "minLength": 1,
        "maxLength": 200
      },
      "verdict": {
        "enum": [
          "approved",
          "rejected"
        ]
      },
      "failedRule": {
        "type": "string",
        "minLength": 1
      }
    },
    "if": {
      "required": [
        "verdict"
      ],
      "properties": {
        "verdict": {
          "const": "rejected"
        }
      }
    },
    "then": {
      "required": [
        "failedRule"
      ]
    },
    "else": {
      "not": {
        "required": [
          "failedRule"
        ]
      }
    }
  },
  'treasury.swap': {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "$id": "https://probono.invalid/schemas/messages/treasury.swap.json",
    "type": "object",
    "additionalProperties": false,
    "required": [
      "v",
      "type",
      "decisionId",
      "hbarIn",
      "usdcOut",
      "minOut",
      "txId"
    ],
    "properties": {
      "v": {
        "$ref": "../defs.json#/$defs/version"
      },
      "type": {
        "const": "treasury.swap"
      },
      "decisionId": {
        "$ref": "../defs.json#/$defs/id"
      },
      "hbarIn": {
        "$ref": "../defs.json#/$defs/amount"
      },
      "usdcOut": {
        "$ref": "../defs.json#/$defs/amount"
      },
      "minOut": {
        "$ref": "../defs.json#/$defs/amount"
      },
      "txId": {
        "$ref": "../defs.json#/$defs/txId"
      }
    }
  },
  'usage.receipt': {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "$id": "https://probono.invalid/schemas/messages/usage.receipt.json",
    "type": "object",
    "additionalProperties": false,
    "required": [
      "v",
      "type",
      "provider",
      "txId",
      "model",
      "modelHash",
      "seed",
      "tokensIn",
      "tokensOut",
      "amount",
      "reqHash",
      "resHash"
    ],
    "properties": {
      "v": {
        "$ref": "../defs.json#/$defs/version"
      },
      "type": {
        "const": "usage.receipt"
      },
      "grantId": {
        "$ref": "../defs.json#/$defs/id"
      },
      "provider": {
        "$ref": "../defs.json#/$defs/agentName"
      },
      "txId": {
        "$ref": "../defs.json#/$defs/txId"
      },
      "model": {
        "type": "string",
        "minLength": 1,
        "maxLength": 64
      },
      "modelHash": {
        "$ref": "../defs.json#/$defs/hash"
      },
      "seed": {
        "$ref": "../defs.json#/$defs/count"
      },
      "tokensIn": {
        "$ref": "../defs.json#/$defs/count"
      },
      "tokensOut": {
        "$ref": "../defs.json#/$defs/count"
      },
      "amount": {
        "$ref": "../defs.json#/$defs/amount"
      },
      "reqHash": {
        "$ref": "../defs.json#/$defs/hash"
      },
      "resHash": {
        "$ref": "../defs.json#/$defs/hash"
      }
    }
  },
}

export const configDocument = {
  "network": "testnet",
  "mirrorNodeUrl": "https://testnet.mirrornode.hedera.com",
  "topics": {
    "requests": {
      "id": "0.0.11726411",
      "memo": "probono:requests:v1"
    },
    "receipts": {
      "id": "0.0.11726414",
      "memo": "probono:receipts:v1"
    }
  },
  "usdc": {
    "tokenId": "0.0.429274",
    "decimals": 6
  },
  "facilitator": {
    "url": "https://api.testnet.blocky402.com",
    "feePayer": "0.0.7162784"
  },
  "ens": {
    "chainId": 11155111,
    "parent": "probono.eth",
    "operator": "0xA166AB3eA874981B6758D110F7640aDa73974824",
    "namespaces": [
      "labs",
      "donors",
      "providers"
    ],
    "indexKey": "agent-index",
    "endpointProtocols": [
      "openai",
      "http"
    ]
  }
}
