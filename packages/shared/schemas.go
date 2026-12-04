package shared

import (
	"fmt"
	"io/fs"
	"path"
	"slices"
	"strings"
	"sync"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

type compiledSchemas struct {
	config           *jsonschema.Schema
	inferenceRequest *jsonschema.Schema
	messages         map[string]*jsonschema.Schema
	types            []string
}

func schemaID(file string) string {
	return "https://probono.invalid/" + file
}

func addSchemaResources(compiler *jsonschema.Compiler) error {
	return fs.WalkDir(assets, "schemas", func(file string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() || !strings.HasSuffix(file, ".json") {
			return err
		}
		handle, err := assets.Open(file)
		if err != nil {
			return err
		}
		defer handle.Close()
		document, err := jsonschema.UnmarshalJSON(handle)
		if err != nil {
			return fmt.Errorf("%s: %w", file, err)
		}
		return compiler.AddResource(schemaID(file), document)
	})
}

var loadSchemas = sync.OnceValues(func() (*compiledSchemas, error) {
	compiler := jsonschema.NewCompiler()
	if err := addSchemaResources(compiler); err != nil {
		return nil, err
	}
	compiled := &compiledSchemas{messages: map[string]*jsonschema.Schema{}}
	var err error
	if compiled.config, err = compiler.Compile(schemaID("schemas/config.json")); err != nil {
		return nil, err
	}
	if compiled.inferenceRequest, err = compiler.Compile(schemaID("schemas/inference-request.json")); err != nil {
		return nil, err
	}
	files, err := fs.Glob(assets, "schemas/messages/*.json")
	if err != nil {
		return nil, err
	}
	for _, file := range files {
		msgType := strings.TrimSuffix(path.Base(file), ".json")
		if _, ok := messageDecoders[msgType]; !ok {
			return nil, fmt.Errorf("%s has no Go struct in messageDecoders", file)
		}
		if compiled.messages[msgType], err = compiler.Compile(schemaID(file)); err != nil {
			return nil, err
		}
		compiled.types = append(compiled.types, msgType)
	}
	for msgType := range messageDecoders {
		if !slices.Contains(compiled.types, msgType) {
			return nil, fmt.Errorf("Go struct for %s has no schema file", msgType)
		}
	}
	slices.Sort(compiled.types)
	return compiled, nil
})

func MessageTypes() ([]string, error) {
	compiled, err := loadSchemas()
	if err != nil {
		return nil, err
	}
	return slices.Clone(compiled.types), nil
}
