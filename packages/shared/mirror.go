package shared

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"time"
)

const DefaultMirrorNodeTimeout = 10 * time.Second

const (
	defaultMirrorNodeURL = "https://testnet.mirrornode.hedera.com"
	maxPageSize          = 100
	maxResponseBytes     = 16 << 20
)

var consensusTimestampPattern = regexp.MustCompile(`^[0-9]{1,19}\.[0-9]{9}$`)

type MirrorNodeError struct {
	Detail string
	Err    error
}

func (e *MirrorNodeError) Error() string {
	if e.Err != nil {
		return "mirror node: " + e.Detail + ": " + e.Err.Error()
	}
	return "mirror node: " + e.Detail
}

func (e *MirrorNodeError) Unwrap() error { return e.Err }

func mirrorError(err error, format string, args ...any) *MirrorNodeError {
	return &MirrorNodeError{Detail: fmt.Sprintf(format, args...), Err: err}
}

type TopicMessage struct {
	SequenceNumber     int64
	ConsensusTimestamp string
	Payer              string
	Message            Message
}

type RejectedTopicMessage struct {
	SequenceNumber     int64
	ConsensusTimestamp string
	Payer              string
	Reason             ReasonCode
	Detail             string
}

type TopicRead struct {
	Messages     []TopicMessage
	Rejected     []RejectedTopicMessage
	NextSequence int64
}

type ReadOptions struct {
	TopicID       string
	FromSequence  int64
	MirrorNodeURL string
	HTTPClient    *http.Client
	PageSize      int
	Timeout       time.Duration
}

type mirrorEntry struct {
	SequenceNumber     *int64  `json:"sequence_number"`
	ConsensusTimestamp *string `json:"consensus_timestamp"`
	PayerAccountID     *string `json:"payer_account_id"`
	Message            *string `json:"message"`
	TopicID            *string `json:"topic_id"`
}

type mirrorPage struct {
	Messages *[]json.RawMessage         `json:"messages"`
	Links    map[string]json.RawMessage `json:"links"`
}

func (options ReadOptions) withDefaults() (ReadOptions, error) {
	if !entityIDPattern.MatchString(options.TopicID) {
		return options, fmt.Errorf("not a topic id: %q", options.TopicID)
	}
	if options.FromSequence < 1 {
		return options, fmt.Errorf("FromSequence must be at least 1, got %d", options.FromSequence)
	}
	if options.PageSize == 0 {
		options.PageSize = maxPageSize
	}
	if options.PageSize < 1 || options.PageSize > maxPageSize {
		return options, fmt.Errorf("PageSize must be between 1 and %d, got %d", maxPageSize, options.PageSize)
	}
	if options.Timeout < 0 {
		return options, fmt.Errorf("Timeout must not be negative, got %v", options.Timeout)
	}
	if options.Timeout == 0 {
		options.Timeout = DefaultMirrorNodeTimeout
	}
	if options.MirrorNodeURL == "" {
		options.MirrorNodeURL = defaultMirrorNodeURL
	}
	if options.HTTPClient == nil {
		options.HTTPClient = http.DefaultClient
	}
	return options, nil
}

func ReadTopic(ctx context.Context, options ReadOptions) (TopicRead, error) {
	options, err := options.withDefaults()
	if err != nil {
		return TopicRead{}, err
	}
	base, err := url.Parse(options.MirrorNodeURL)
	if err != nil {
		return TopicRead{}, err
	}
	result := TopicRead{NextSequence: options.FromSequence}
	next, err := base.Parse(fmt.Sprintf("/api/v1/topics/%s/messages?sequencenumber=gte:%d&order=asc&limit=%d",
		options.TopicID, options.FromSequence, options.PageSize))
	if err != nil {
		return result, err
	}
	for next != nil {
		page, err := fetchPage(ctx, options.HTTPClient, next, options.Timeout)
		if err != nil {
			return result, err
		}
		for _, raw := range *page.Messages {
			if err := result.add(raw, options.TopicID); err != nil {
				return result, err
			}
		}
		if next, err = nextPageURL(page, base, options.TopicID); err != nil {
			return result, err
		}
	}
	return result, nil
}

func fetchPage(ctx context.Context, client *http.Client, target *url.URL, timeout time.Duration) (mirrorPage, error) {
	var page mirrorPage
	requestCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	timedOut := func(err error) error {
		if ctx.Err() == nil && errors.Is(requestCtx.Err(), context.DeadlineExceeded) {
			return mirrorError(err, "request to %s timed out after %v", target, timeout)
		}
		return nil
	}
	request, err := http.NewRequestWithContext(requestCtx, http.MethodGet, target.String(), nil)
	if err != nil {
		return page, err
	}
	request.Header.Set("Accept", "application/json")
	response, err := client.Do(request)
	if err != nil {
		if timeoutErr := timedOut(err); timeoutErr != nil {
			return page, timeoutErr
		}
		return page, mirrorError(err, "request to %s failed", target)
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode > 299 {
		return page, mirrorError(nil, "HTTP %d from %s", response.StatusCode, target)
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, maxResponseBytes)).Decode(&page); err != nil {
		if timeoutErr := timedOut(err); timeoutErr != nil {
			return page, timeoutErr
		}
		return page, mirrorError(err, "body is not the expected JSON")
	}
	if page.Messages == nil {
		return page, mirrorError(nil, "response has no messages array")
	}
	if _, ok := page.Links["next"]; !ok {
		return page, mirrorError(nil, "response has no links.next")
	}
	return page, nil
}

func nextPageURL(page mirrorPage, base *url.URL, topicID string) (*url.URL, error) {
	var next *string
	if err := json.Unmarshal(page.Links["next"], &next); err != nil {
		return nil, mirrorError(err, "links.next is not a string or null")
	}
	if next == nil || len(*page.Messages) == 0 {
		return nil, nil
	}
	target, err := base.Parse(*next)
	if err != nil || target.Scheme != base.Scheme || target.Host != base.Host ||
		target.Path != "/api/v1/topics/"+topicID+"/messages" {
		return nil, mirrorError(err, "unexpected next link %q", *next)
	}
	return target, nil
}

func (result *TopicRead) add(raw json.RawMessage, topicID string) error {
	var entry mirrorEntry
	if err := json.Unmarshal(raw, &entry); err != nil {
		return mirrorError(err, "malformed message entry")
	}
	switch {
	case entry.TopicID == nil || *entry.TopicID != topicID:
		return mirrorError(nil, "entry does not belong to topic %s", topicID)
	case entry.SequenceNumber == nil || *entry.SequenceNumber != result.NextSequence:
		return mirrorError(nil, "expected sequence number %d", result.NextSequence)
	case entry.ConsensusTimestamp == nil || !consensusTimestampPattern.MatchString(*entry.ConsensusTimestamp):
		return mirrorError(nil, "malformed consensus_timestamp")
	case entry.PayerAccountID == nil || !entityIDPattern.MatchString(*entry.PayerAccountID):
		return mirrorError(nil, "malformed payer_account_id")
	case entry.Message == nil:
		return mirrorError(nil, "entry has no message")
	}
	payload, err := base64.StdEncoding.DecodeString(*entry.Message)
	if err != nil {
		return mirrorError(err, "message is not valid base64")
	}
	message, err := DecodeMessage(payload)
	var invalid *ValidationError
	switch {
	case err == nil:
		result.Messages = append(result.Messages, TopicMessage{
			SequenceNumber: result.NextSequence, ConsensusTimestamp: *entry.ConsensusTimestamp,
			Payer: *entry.PayerAccountID, Message: message,
		})
	case errors.As(err, &invalid):
		result.Rejected = append(result.Rejected, RejectedTopicMessage{
			SequenceNumber: result.NextSequence, ConsensusTimestamp: *entry.ConsensusTimestamp,
			Payer: *entry.PayerAccountID, Reason: invalid.Reason, Detail: invalid.Detail,
		})
	default:
		return err
	}
	result.NextSequence++
	return nil
}
