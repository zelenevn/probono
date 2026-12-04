package shared

import "testing"

func TestTransactionIDConverters(t *testing.T) {
	fromDecisionRecord := [][2]string{
		{"0.0.7162784@1796375473.285836711", "0.0.7162784-1796375473-285836711"},
		{"0.0.7162784@1796331822.098994921", "0.0.7162784-1796331822-098994921"},
		{"0.0.11700642@1796375104.992618021", "0.0.11700642-1796375104-992618021"},
		{"0.0.9185802@1796331826.096685285", "0.0.9185802-1796331826-096685285"},
	}
	for _, pair := range fromDecisionRecord {
		mirror, err := ToMirrorTxID(pair[0])
		if err != nil || mirror != pair[1] {
			t.Errorf("ToMirrorTxID(%s) = %s, %v", pair[0], mirror, err)
		}
		sdk, err := ToSDKTxID(pair[1])
		if err != nil || sdk != pair[0] {
			t.Errorf("ToSDKTxID(%s) = %s, %v", pair[1], sdk, err)
		}
	}
	if got, _ := ToMirrorTxID("0.0.5@1796375473.5"); got != "0.0.5-1796375473-000000005" {
		t.Errorf("short nanoseconds not padded: %s", got)
	}
	for _, bad := range []string{"garbage", "0.0.5@1796375473", "0.0.5@1796375473.1234567890", "0.0.5@1796375473.5?scheduled", "0.0.5-1796375473-285836711"} {
		if _, err := ToMirrorTxID(bad); err == nil {
			t.Errorf("ToMirrorTxID accepted %s", bad)
		}
	}
	for _, bad := range []string{"0.0.5@1796375473.285836711", "0.0.5-1796375473-5", "0.0.0-1-000000001"} {
		if _, err := ToSDKTxID(bad); err == nil {
			t.Errorf("ToSDKTxID accepted %s", bad)
		}
	}
}
