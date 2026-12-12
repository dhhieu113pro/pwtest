'use strict';

const Ajv2020 = require('ajv/dist/2020');
const addFormats = require('ajv-formats');

const ajv = new Ajv2020({ allErrors: true, strict: false, ownProperties: true, addUsedSchema: false });
addFormats(ajv);

function compileSchema(schema) {
  const validate = ajv.compile(schema);
  if (validate.$async) throw new Error('Async response schemas are unsupported');
  return validate;
}

module.exports = { compileSchema };
