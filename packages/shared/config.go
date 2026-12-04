package shared

import (
	"bytes"
	"encoding/json"
)

type TopicConfig struct {
	ID   string `json:"id"`
	Memo string `json:"memo"`
}

type Config struct {
	Network       string `json:"network"`
	MirrorNodeURL string `json:"mirrorNodeUrl"`
	Topics        struct {
		Requests TopicConfig `json:"requests"`
		Receipts TopicConfig `json:"receipts"`
	} `json:"topics"`
	USDC struct {
		TokenID  string `json:"tokenId"`
		Decimals int    `json:"decimals"`
	} `json:"usdc"`
	Facilitator struct {
		URL      string `json:"url"`
		FeePayer string `json:"feePayer"`
	} `json:"facilitator"`
	ENS struct {
		ChainID           int      `json:"chainId"`
		Parent            string   `json:"parent"`
		Operator          string   `json:"operator"`
		Namespaces        []string `json:"namespaces"`
		IndexKey          string   `json:"indexKey"`
		EndpointProtocols []string `json:"endpointProtocols"`
	} `json:"ens"`
}

func LoadConfig() (Config, error) {
	var config Config
	raw, err := assets.ReadFile("config/probono.json")
	if err != nil {
		return config, err
	}
	compiled, err := loadSchemas()
	if err != nil {
		return config, err
	}
	generic, err := decodeJSON(raw)
	if err != nil {
		return config, err
	}
	if err := compiled.config.Validate(generic); err != nil {
		return config, err
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	return config, decoder.Decode(&config)
}
