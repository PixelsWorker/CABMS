<?php
// Isolated behavioral harness for the real CABMS_REST_API class. No WordPress/database/network.
define('ABSPATH', __DIR__);
$GLOBALS['options'] = array('cabms_lead_relay_settings' => array('webhook_secret' => 'synthetic-webhook-secret', 'workspace_id' => 'solarcell'));
function add_action($hook, $callback) {}
function register_rest_route($namespace, $route, $args) { $GLOBALS['route'] = array($namespace, $route, $args); }
function get_option($key, $default = false) { return $GLOBALS['options'][$key] ?? $default; }
function sanitize_text_field($v) { return is_string($v) ? trim(strip_tags($v)) : ''; }
function sanitize_email($v) { return is_string($v) ? strtolower(trim($v)) : ''; }
function sanitize_textarea_field($v) { return is_string($v) ? trim(strip_tags($v)) : ''; }
function esc_url_raw($v) { return is_string($v) ? trim($v) : ''; }
function is_email($v) { return is_string($v) && filter_var($v, FILTER_VALIDATE_EMAIL) !== false; }
class WP_Error { public $code; public $message; public $data; function __construct($c,$m='',$d=array()){$this->code=$c;$this->message=$m;$this->data=$d;} }
class WP_REST_Response { public $data; public $status; function __construct($d=null,$s=200){$this->data=$d;$this->status=$s;} }
class SyntheticRequest {
  private $headers; private $body; private $json; private $params;
  function __construct($headers=array(),$body='{}',$json=array(),$params=array()){$this->headers=$headers;$this->body=$body;$this->json=$json;$this->params=$params;}
  function get_header($name){$key=strtolower($name); return array_key_exists($key,$this->headers) ? $this->headers[$key] : null;}
  function get_body(){return $this->body;}
  function get_json_params(){return $this->json;}
  function get_params(){return $this->params;}
}
class CABMS_Lead_Dispatcher {
  public static $calls=array(); public static $handler;
  public static function process_lead($data,$source,$form,$url,$manualReview=''){ self::$calls[]=array($data,$source,$form,$url,$manualReview); return call_user_func(self::$handler,$data,$source,$form,$url,$manualReview); }
}
if (!isset($argv[1], $argv[2]) || !is_string($argv[1]) || !is_file($argv[1]) || !is_string($argv[2]) || !is_file($argv[2])) {
  fwrite(STDERR, "Usage: php rest-webhook-test.php <absolute-path-to-class-cabms-rest-api.php> <absolute-path-to-class-cabms-form-mapping.php>\n");
  exit(2);
}
$restApiSource=realpath($argv[1]);
$formMappingSource=realpath($argv[2]);
if ($restApiSource===false || $formMappingSource===false) {
  fwrite(STDERR, "REST API or Form Mapping source path could not be resolved.\n");
  exit(2);
}
require $restApiSource;
require_once $formMappingSource;
function check($ok,$label){$GLOBALS['checks']++; if(!$ok){$GLOBALS['failures']++; echo "FAIL: $label\n";} else echo "PASS: $label\n";}
function make_hmac_request($secret,$timestamp=null,$body='{"customer_name":"Ada Example","email":"ada@example.invalid","phone":"0412345678","service_requested":"Solar repair"}'){
  $timestamp=(string)($timestamp ?? time());
  return new SyntheticRequest(array('x-cabms-timestamp'=>$timestamp,'x-cabms-signature'=>hash_hmac('sha256',$timestamp.'.'.$body,$secret),'idempotency-key'=>'google-row-42'),$body,json_decode($body,true));
}
$GLOBALS['checks']=0;$GLOBALS['failures']=0;
$valid=make_hmac_request('synthetic-webhook-secret');
check(CABMS_REST_API::verify_webhook_permission($valid)===true,'valid HMAC authorizes');
$bad=new SyntheticRequest(array('x-cabms-timestamp'=>(string)time(),'x-cabms-signature'=>str_repeat('0',64)), '{}', array());
$r=CABMS_REST_API::verify_webhook_permission($bad); check($r instanceof WP_Error && $r->data['status']===403,'invalid HMAC is rejected with 403');
$old=make_hmac_request('synthetic-webhook-secret',time()-301);
$r=CABMS_REST_API::verify_webhook_permission($old); check($r instanceof WP_Error && $r->data['status']===401,'stale HMAC timestamp is rejected with 401');
$GLOBALS['options']['cabms_lead_relay_settings']['webhook_secret']='';
$r=CABMS_REST_API::verify_webhook_permission(new SyntheticRequest(array('authorization'=>'Bearer synthetic-webhook-secret')));
check($r instanceof WP_Error && $r->data['status']===503,'missing configured secret fails closed even with Bearer');
$GLOBALS['options']['cabms_lead_relay_settings']['webhook_secret']='synthetic-webhook-secret';
$bearer=new SyntheticRequest(array('authorization'=>'Bearer synthetic-webhook-secret'));
check(CABMS_REST_API::verify_webhook_permission($bearer)===true,'current implementation accepts exact Bearer shared secret (undocumented compatibility path)');
$hmacInvalidBearerValid=new SyntheticRequest(array('x-cabms-timestamp'=>(string)time(),'x-cabms-signature'=>str_repeat('0',64),'authorization'=>'Bearer synthetic-webhook-secret'), '{}', array());
check(CABMS_REST_API::verify_webhook_permission($hmacInvalidBearerValid)===true,'invalid HMAC falls through to configured-secret Bearer (current behavior)');
$wrongBearer=new SyntheticRequest(array('x-cabms-timestamp'=>(string)time(),'x-cabms-signature'=>str_repeat('0',64),'authorization'=>'Bearer wrong-secret'));
$r=CABMS_REST_API::verify_webhook_permission($wrongBearer); check($r instanceof WP_Error,'invalid HMAC plus invalid Bearer is rejected');

CABMS_Lead_Dispatcher::$handler=function($data){return array('success'=>true,'submission_id'=>17,'idempotency_key'=>$data['idempotency_key'],'local_saved'=>true,'relay_queued'=>true,'delivery_status'=>'queued');};
$validBody=array('workspace_id'=>'solarcell','customer_name'=>'Ada Example','email'=>'ada@example.invalid','phone'=>'0412345678','service_requested'=>'Solar repair','idempotency_key'=>'google-row-42');
$wrongWorkspace=$validBody; $wrongWorkspace['workspace_id']='cctv';
$before=count(CABMS_Lead_Dispatcher::$calls);
$wrongWorkspaceResponse=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array(),json_encode($wrongWorkspace),$wrongWorkspace));
check($wrongWorkspaceResponse instanceof WP_REST_Response && $wrongWorkspaceResponse->status===422 && count(CABMS_Lead_Dispatcher::$calls)===$before, 'workspace mismatch is rejected before local persistence');
$missingKeyBody=$validBody; unset($missingKeyBody['idempotency_key']);
$before=count(CABMS_Lead_Dispatcher::$calls);
$missingKeyResponse=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array(),json_encode($missingKeyBody),$missingKeyBody));
check($missingKeyResponse instanceof WP_REST_Response && $missingKeyResponse->status===422 && count(CABMS_Lead_Dispatcher::$calls)===$before, 'POST-FIX: missing idempotency key is clearly rejected before persistence');
$zeroBody=$validBody; $zeroBody['idempotency_key']='0';
$zeroResponse=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array(),json_encode($zeroBody),$zeroBody));
check($zeroResponse instanceof WP_REST_Response && $zeroResponse->status===200 && CABMS_Lead_Dispatcher::$calls[count(CABMS_Lead_Dispatcher::$calls)-1][0]['idempotency_key']==='0', 'POST-FIX: explicit string zero is preserved as a valid idempotency key');
$validResponse=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array('idempotency-key'=>'google-row-42'),json_encode($validBody),$validBody));
check($validResponse instanceof WP_REST_Response && $validResponse->status===200,'queued local persistence response uses HTTP 200');
check(($validResponse->data['local_saved']??false)===true && ($validResponse->data['submission_id']??null)===17,'local persistence receipt fields pass through');
check(($validResponse->data['delivery_status']??'')==='queued','queued state remains distinct from delivered');
$duplicateBody=$validBody;
CABMS_Lead_Dispatcher::$handler=function($data){return array('success'=>true,'submission_id'=>17,'idempotency_key'=>$data['idempotency_key'],'message'=>'Duplicate submission ignored (local idempotency).');};
$dup1=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array('idempotency-key'=>'google-row-42'),json_encode($duplicateBody),$duplicateBody));
$dup2=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array('idempotency-key'=>'google-row-42'),json_encode($duplicateBody),$duplicateBody));
check(count(CABMS_Lead_Dispatcher::$calls)>=3,'duplicate request reaches idempotent dispatcher twice with same key');
check(CABMS_Lead_Dispatcher::$calls[count(CABMS_Lead_Dispatcher::$calls)-1][0]['idempotency_key']==='google-row-42','header idempotency key is preserved');
check($dup1->status===200 && $dup2->status===200 && $dup2->data['submission_id']===$dup1->data['submission_id'],'duplicate persistence receipt points to same local row');

CABMS_Lead_Dispatcher::$handler=function($data){return array('success'=>false,'submission_id'=>17,'idempotency_key'=>$data['idempotency_key'],'http_status'=>422,'retryable'=>false,'local_saved'=>true,'error'=>'Worker validation failed');};
$terminal422=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array('idempotency-key'=>'google-row-42'),json_encode($validBody),$validBody));
check($terminal422->status===422 && ($terminal422->data['local_saved']??false)===true && ($terminal422->data['delivery_status']??'')==='pending', 'POST-FIX: persisted terminal Worker 422 remains a local validation outcome, not payload conflict');

CABMS_Lead_Dispatcher::$handler=function($data){return array('success'=>false,'submission_id'=>17,'idempotency_key'=>$data['idempotency_key'],'http_status'=>409,'retryable'=>true,'error'=>'INTAKE_UNCONFIRMED');};
$uncertain409=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array('idempotency-key'=>'google-row-42'),json_encode($validBody),$validBody));
check($uncertain409->status===503 && ($uncertain409->data['delivery_status']??'')==='unconfirmed', 'POST-FIX: retryable INTAKE_UNCONFIRMED 409 remains retryable/unconfirmed, not payload conflict');
CABMS_Lead_Dispatcher::$handler=function($data){return array('success'=>false,'submission_id'=>17,'idempotency_key'=>$data['idempotency_key'],'retryable'=>false,'error'=>'Idempotency key is already bound to a different enquiry payload.');};
$payloadConflict=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array('idempotency-key'=>'google-row-42'),json_encode($validBody),$validBody));
check($payloadConflict->status===409 && ($payloadConflict->data['local_saved']??false)===true && ($payloadConflict->data['delivery_status']??'')==='rejected', 'POST-FIX: non-retryable same-key/different-payload conflict returns 409 with prior-row receipt');

// Approved contact-policy criteria. Dispatcher is mocked to expose only the actual REST arguments/result mapping.
CABMS_Lead_Dispatcher::$handler=function($data,$source,$form,$url,$manualReview){
  if ($manualReview !== '') return array('success'=>true,'submission_id'=>31,'idempotency_key'=>$data['idempotency_key']??'','local_saved'=>true,'relay_blocked'=>true,'manual_review'=>true,'sync_status'=>'review_required');
  if (empty($data['email']) && empty($data['phone'])) return array('success'=>false,'http_status'=>422,'error'=>'Provide a valid email address or phone number.','local_saved'=>false);
  return array('success'=>true,'submission_id'=>32,'idempotency_key'=>$data['idempotency_key']??'','local_saved'=>true,'relay_queued'=>true,'delivery_status'=>'queued');
};
$reviewCases=array(
  'missing name'=>array('workspace_id'=>'solarcell','email'=>'ada@example.invalid','phone'=>'0412345678','service_requested'=>'Solar repair','idempotency_key'=>'review-name'),
  'missing service'=>array('workspace_id'=>'solarcell','customer_name'=>'Ada Example','email'=>'ada@example.invalid','phone'=>'0412345678','idempotency_key'=>'review-service'),
  'email-only contact'=>array('workspace_id'=>'solarcell','customer_name'=>'Ada Example','email'=>'ada@example.invalid','phone'=>'','service_requested'=>'Solar repair','idempotency_key'=>'review-email'),
  'phone-only contact'=>array('workspace_id'=>'solarcell','customer_name'=>'Ada Example','email'=>'','phone'=>'0412345678','service_requested'=>'Solar repair','idempotency_key'=>'review-phone'),
);
foreach ($reviewCases as $case=>$casePayload) {
  $before=count(CABMS_Lead_Dispatcher::$calls);
  $caseResponse=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array(),json_encode($casePayload),$casePayload));
  $newCalls=count(CABMS_Lead_Dispatcher::$calls)-$before;
  $caseCall=$newCalls ? CABMS_Lead_Dispatcher::$calls[count(CABMS_Lead_Dispatcher::$calls)-1] : null;
  $missingField=strpos($case,'name')!==false ? 'customer_name' : (strpos($case,'service')!==false ? 'service_requested' : (strpos($case,'email-only')!==false ? 'phone' : (strpos($case,'phone-only')!==false ? 'email' : '')));
  if ($missingField!=='') check(($caseCall[0][$missingField]??'')==='', 'POST-FIX: '.$case.' field is not fabricated');
  check(is_array($caseCall) && trim((string)$caseCall[4])!=='', 'POST-FIX: '.$case.' is explicitly sent to local review');
  check($caseResponse instanceof WP_REST_Response && $caseResponse->status===200 && ($caseResponse->data['local_saved']??false)===true && ($caseResponse->data['manual_review']??false)===true, 'POST-FIX: '.$case.' is locally accepted as review_required');
}
$noContact=array('workspace_id'=>'solarcell','customer_name'=>'Ada Example','email'=>'','phone'=>'','service_requested'=>'Solar repair','idempotency_key'=>'no-contact');
$before=count(CABMS_Lead_Dispatcher::$calls);
$noContactResponse=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array(),json_encode($noContact),$noContact));
check(count(CABMS_Lead_Dispatcher::$calls)===$before, 'POST-FIX: no-usable-contact is rejected before persistence (no row)');
check($noContactResponse instanceof WP_REST_Response && $noContactResponse->status===422 && !empty($noContactResponse->data['error']), 'POST-FIX: no-usable-contact returns clear HTTP 422');
$overLimit=array('workspace_id'=>'solarcell','customer_name'=>str_repeat('N',121),'email'=>str_repeat('e',245).'@x.invalid','phone'=>'0412345678','service_requested'=>str_repeat('S',501),'idempotency_key'=>'over-limit');
$before=count(CABMS_Lead_Dispatcher::$calls);
$overResponse=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array(),json_encode($overLimit),$overLimit));
check(count(CABMS_Lead_Dispatcher::$calls)===$before, 'POST-FIX: over-contract payload is rejected before local persistence');
check($overResponse instanceof WP_REST_Response && $overResponse->status>=400 && $overResponse->status<500, 'POST-FIX: over-contract payload maps to 4xx');
$malformed=array('workspace_id'=>'solarcell','customer_name'=>array('unexpected'),'email'=>'malformed@example.invalid','phone'=>'0412345678','service_requested'=>'Solar repair');
$before=count(CABMS_Lead_Dispatcher::$calls);
$malformedResponse=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array(),json_encode($malformed),$malformed));
check(count(CABMS_Lead_Dispatcher::$calls)===$before, 'POST-FIX: malformed field types are rejected before persistence');
check($malformedResponse instanceof WP_REST_Response && $malformedResponse->status===422, 'POST-FIX: malformed field type returns HTTP 422');
$fieldLimits=array('customer_name'=>120,'email'=>254,'phone'=>40,'service_requested'=>500,'site_address'=>500,'notes'=>2000);
foreach ($fieldLimits as $field=>$limit) {
  $boundary=array('workspace_id'=>'solarcell','customer_name'=>'Ada Example','email'=>'ada@example.invalid','phone'=>'0412345678','service_requested'=>'Solar repair','site_address'=>'Southport','notes'=>'Please contact me.','idempotency_key'=>'field-boundary-'.$field);
  if ($field==='email') $boundary[$field]=str_repeat('a',244).'@x.invalid';
  else $boundary[$field]=str_repeat($field==='phone'?'4':($field==='customer_name'?'N':($field==='site_address'?'A':($field==='notes'?'n':'S'))),$limit);
  $before=count(CABMS_Lead_Dispatcher::$calls);
  $accepted=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array(),json_encode($boundary),$boundary));
  check($accepted instanceof WP_REST_Response && $accepted->status===200 && count(CABMS_Lead_Dispatcher::$calls)===$before+1, 'POST-FIX: '.$field.' at its independent Worker limit is accepted');
  $boundary[$field].='X';
  $before=count(CABMS_Lead_Dispatcher::$calls);
  $rejected=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array(),json_encode($boundary),$boundary));
  check($rejected instanceof WP_REST_Response && $rejected->status===422 && count(CABMS_Lead_Dispatcher::$calls)===$before, 'POST-FIX: '.$field.' over its independent Worker limit is rejected before persistence');
}
$threeUrls=array('workspace_id'=>'solarcell','customer_name'=>'Ada Example','email'=>'ada@example.invalid','phone'=>'0412345678','service_requested'=>'Solar repair','notes'=>'https://one.invalid,https://two.invalid https://three.invalid','idempotency_key'=>'three-urls');
$before=count(CABMS_Lead_Dispatcher::$calls);
$threeResponse=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array(),json_encode($threeUrls),$threeUrls));
check($threeResponse instanceof WP_REST_Response && $threeResponse->status===200 && count(CABMS_Lead_Dispatcher::$calls)===$before+1, 'POST-FIX: three URL prefixes are accepted');
$fourUrls=$threeUrls; $fourUrls['notes']='https://one.invalid,https://two.invalid,https://three.invalid,https://four.invalid'; $fourUrls['idempotency_key']='four-urls';
$before=count(CABMS_Lead_Dispatcher::$calls);
$fourResponse=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array(),json_encode($fourUrls),$fourUrls));
check($fourResponse instanceof WP_REST_Response && $fourResponse->status===422 && count(CABMS_Lead_Dispatcher::$calls)===$before, 'POST-FIX: four comma-separated URL prefixes are rejected before persistence');
CABMS_Lead_Dispatcher::$handler=function(){return array('success'=>false,'error'=>'Local persistence unavailable','retryable'=>false);};
$operational=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array(),json_encode($validBody),$validBody));
check($operational instanceof WP_REST_Response && $operational->status>=500, 'POST-FIX: operational persistence failure remains 5xx');
check(($operational->data['delivery_status']??'')==='unconfirmed' && ($operational->data['local_saved']??true)===false, 'POST-FIX: operational failure is reported as unconfirmed local persistence');
check(strpos($operational->data['error']??'', 'Local persistence unavailable')===false, 'POST-FIX: operational details are not exposed to webhook caller');

CABMS_Lead_Dispatcher::$handler=function($data){return array('success'=>true,'submission_id'=>18,'local_saved'=>true,'relay_blocked'=>true,'manual_review'=>true);};
$blocked=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array(),json_encode($reviewCases['missing name']),$reviewCases['missing name']));
check($blocked->status===200 && ($blocked->data['relay_blocked']??false)===true,'locally retained/manual-review outcome remains distinguishable');
CABMS_Lead_Dispatcher::$handler=function($data){return array('success'=>true,'submission_id'=>18,'local_saved'=>true,'delivery_status'=>'delivered','cabms_enquiry_id'=>'ENQ-SYNTH-1');};
$delivered=CABMS_REST_API::handle_google_form_webhook(new SyntheticRequest(array(),json_encode($validBody),$validBody));
check($delivered->status===200 && ($delivered->data['cabms_enquiry_id']??'')==='ENQ-SYNTH-1','confirmed Worker receipt is passed through as delivered');

echo "RESULT: {$GLOBALS['checks']} checks, {$GLOBALS['failures']} failures\n";
exit($GLOBALS['failures'] ? 1 : 0);
