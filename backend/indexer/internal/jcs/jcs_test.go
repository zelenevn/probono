package jcs

import (
	"bytes"
	"testing"
)

func TestWriteString(t *testing.T) {
	tests := map[string]string{
		"":                    `""`,
		"plain":               `"plain"`,
		`a"b\c`:               `"a\"b\\c"`,
		"\b\f\n\r\t":          `"\b\f\n\r\t"`,
		"\x00\x01\x1f":        `"\u0000\u0001\u001f"`,
		"\x7f":                "\"\x7f\"",
		"<&>/":                `"<&>/"`,
		"Étude «café» — 研究 🧪": `"Étude «café» — 研究 🧪"`,
	}
	for in, want := range tests {
		var b bytes.Buffer
		WriteString(&b, in)
		if got := b.String(); got != want {
			t.Errorf("WriteString(%q) = %s, want %s", in, got, want)
		}
	}
}
