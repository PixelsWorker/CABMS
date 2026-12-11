import {test} from 'node:test';
import assert from 'node:assert/strict';
import {templateDraftContent} from '../src/utils/templateServerMapping.ts';
test('starting a template draft never invents a wording suffix',()=>{
 assert.equal(templateDraftContent('', 'Approved terms'),'Approved terms');
 assert.equal(templateDraftContent('Edited terms','Approved terms',true),'Edited terms');
});
test('unedited template content does not use a stale editor buffer',()=>{
 assert.equal(templateDraftContent('Other template text','Current template text',false),'Current template text');
 assert.equal(templateDraftContent('Edited text','Current template text',true),'Edited text');
});
