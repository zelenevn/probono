package shared

import (
	"fmt"
	"regexp"
	"strings"
)

var (
	entityIDPattern   = regexp.MustCompile(`^0\.0\.[1-9][0-9]*$`)
	sdkTxIDPattern    = regexp.MustCompile(`^(0\.0\.[1-9][0-9]*)@([0-9]{1,19})\.([0-9]{1,9})$`)
	mirrorTxIDPattern = regexp.MustCompile(`^(0\.0\.[1-9][0-9]*)-([0-9]{1,19})-([0-9]{9})$`)
)

func ToMirrorTxID(sdkTxID string) (string, error) {
	match := sdkTxIDPattern.FindStringSubmatch(sdkTxID)
	if match == nil {
		return "", fmt.Errorf("not an SDK transaction id: %q", sdkTxID)
	}
	nanos := strings.Repeat("0", 9-len(match[3])) + match[3]
	return match[1] + "-" + match[2] + "-" + nanos, nil
}

func ToSDKTxID(mirrorTxID string) (string, error) {
	match := mirrorTxIDPattern.FindStringSubmatch(mirrorTxID)
	if match == nil {
		return "", fmt.Errorf("not a Mirror Node transaction id: %q", mirrorTxID)
	}
	return match[1] + "@" + match[2] + "." + match[3], nil
}
