import { Ajv, type Options } from 'ajv'
import { Ajv2019 } from 'ajv/dist/2019.js'
import { Ajv2020 } from 'ajv/dist/2020.js'
import formats from 'ajv-formats'

const options: Options = { strict: false, ownProperties: true, addUsedSchema: false, logger: false }
const addFormats = formats.default
const draft7 = addFormats(new Ajv(options))
const draft2019 = addFormats(new Ajv2019(options))
const draft2020 = addFormats(new Ajv2020(options))

export const mcpSchemaValidator = {
  getValidator<T>(schema: Record<string, unknown>) {
    const dialect = typeof schema.$schema === 'string' ? schema.$schema.replace(/#$/, '') : undefined
    const engine = dialect === 'http://json-schema.org/draft-07/schema' ? draft7
      : dialect === 'https://json-schema.org/draft/2019-09/schema' ? draft2019 : draft2020
    const validate = engine.compile<T>(schema)
    // The compiled function can live with the tool, without retaining schemas from past turns.
    engine.removeSchema(schema)
    if (Object.hasOwn(validate, '$async')) throw new Error('Async tool schema')
    return (input: unknown) => validate(input)
      ? { valid: true as const, data: input, errorMessage: undefined }
      : { valid: false as const, data: undefined, errorMessage: 'Invalid JSON Schema value' }
  },
}

