"""What the gate knows of PowerShell's own commands: their aliases, their parameters, and which of
them only read. A cmdlet that is in none of these tables is a program the gate does not know.

A parameter line reads `Positional,ones | Valued,ones | Switches`, each with its aliases behind `/`; an argument
is matched like PowerShell does it, by name, alias or unambiguous start (`-Rec`, `-lp`).
"""

import re

PS_COMMON = """ErrorAction/ea WarningAction/wa InformationAction/infa ProgressAction/proga ErrorVariable/ev
WarningVariable/wv InformationVariable/iv OutVariable/ov OutBuffer/ob PipelineVariable/pv""".split()
PS_COMMON_SWITCHES = "Verbose/vb Debug/db WhatIf/wi Confirm/cf UseTransaction/usetx".split()

_LP = "LiteralPath/PSPath/LP"
_SEL = "Filter,Include,Exclude,Credential"
_WEB = ("Uri | Method,CustomMethod/CM,Body,Headers,OutFile,InFile,ContentType,TimeoutSec/ConnectionTimeoutSeconds,"
        "OperationTimeoutSeconds,HttpVersion,WebSession,SessionVariable/SV,Authentication,Credential,"
        "CertificateThumbprint,Certificate,SslProtocol,Token,UserAgent,MaximumRedirection,MaximumRetryCount,"
        "RetryIntervalSec,UnixSocket,Proxy,ProxyCredential,Form,TransferEncoding,MaximumFollowRelLink/ML,"
        "ResponseHeadersVariable/RHV,StatusCodeVariable | UseBasicParsing,PassThru,Resume,SkipHttpErrorCheck,"
        "SkipCertificateCheck,SkipHeaderValidation,DisableKeepAlive,UseDefaultCredentials,NoProxy,"
        "ProxyUseDefaultCredentials,AllowInsecureRedirect,AllowUnencryptedAuthentication,"
        "PreserveAuthorizationOnRedirect,PreserveHttpMethodOnRedirect,FollowRelLink/FL")

PS_PARAMS = {k.lower(): v for k, v in {
    "Set-Content": "Path,Value | %s,%s,Encoding,Stream | PassThru,Force,NoNewline,AsByteStream" % (_LP, _SEL),
    "Add-Content": "Path,Value | %s,%s,Encoding,Stream | PassThru,Force,NoNewline,AsByteStream" % (_LP, _SEL),
    "Clear-Content": "Path | %s,%s,Stream | Force" % (_LP, _SEL),
    "Get-Content": "Path | %s,%s,ReadCount,TotalCount/First/Head,Tail/Last,Delimiter,Encoding,Stream | "
                   "Force,Wait,Raw,AsByteStream" % (_LP, _SEL),
    "Get-ChildItem": "Path,Filter | %s,Include,Exclude,Depth,Attributes,Credential,CodeSigningCert | Recurse/s/r,Force,"
                     "Name,FollowSymlink,Directory/ad,File/af,Hidden/ah/h,ReadOnly/ar,System/as" % _LP,
    "Get-Item": "Path | %s,%s,Stream | Force" % (_LP, _SEL),
    "Out-File": "FilePath/Path,Encoding | %s,Width,InputObject | Append,Force,NoClobber/NoOverwrite,NoNewline" % _LP,
    "Tee-Object": "FilePath/Path | %s,InputObject,Variable,Encoding | Append" % _LP,
    "New-Item": "Path | Name,ItemType/Type,Value/Target,Credential,Options | Force",
    "mkdir": "Path | Name,ItemType/Type,Value/Target,Credential | Force",
    "Copy-Item": "Path,Destination | %s,%s,FromSession,ToSession | Container,Force,Recurse,PassThru" % (_LP, _SEL),
    "Move-Item": "Path,Destination | %s,%s | Force,PassThru" % (_LP, _SEL),
    "Rename-Item": "Path,NewName | %s,Credential | Force,PassThru" % _LP,
    "Remove-Item": "Path | %s,%s,Stream | Recurse,Force" % (_LP, _SEL),
    "Clear-Item": "Path | %s,%s | Force" % (_LP, _SEL),
    "Set-Item": "Path,Value | %s,%s,Options,Type | Force,PassThru" % (_LP, _SEL),
    "Set-ItemProperty": "Path,Name/PSProperty,Value | %s,%s,InputObject,Type | PassThru,Force" % (_LP, _SEL),
    "New-ItemProperty": "Path,Name/PSProperty | %s,%s,PropertyType/Type,Value | Force" % (_LP, _SEL),
    "Remove-ItemProperty": "Path,Name/PSProperty | %s,%s | Force" % (_LP, _SEL),
    "Clear-ItemProperty": "Path,Name | %s,%s | Force,PassThru" % (_LP, _SEL),
    "Copy-ItemProperty": "Path,Destination,Name/PSProperty | %s,%s | Force,PassThru" % (_LP, _SEL),
    "Move-ItemProperty": "Path,Destination,Name/PSProperty | %s,%s | Force,PassThru" % (_LP, _SEL),
    "Rename-ItemProperty": "Path,Name/PSProperty,NewName | %s,%s | Force,PassThru" % (_LP, _SEL),
    "Set-Acl": "Path,AclObject | %s,InputObject,CentralAccessPolicy,Filter,Include,Exclude | ClearCentralAccessPolicy,"
               "Passthru" % _LP,
    "Unblock-File": "Path | %s |" % _LP,
    "Set-Location": "Path | %s,StackName | PassThru" % _LP,
    "Push-Location": "Path | %s,StackName | PassThru" % _LP,
    "Pop-Location": " | StackName | PassThru",
    "Expand-Archive": "Path,DestinationPath | LiteralPath/PSPath | Force,PassThru",
    "Compress-Archive": "Path,DestinationPath | LiteralPath/PSPath,CompressionLevel | Update,Force,PassThru",
    "Export-Csv": "Path,Delimiter | %s,InputObject,Encoding,QuoteFields/QF,UseQuotes/UQ | Force,NoClobber/NoOverwrite,"
                  "Append,UseCulture,IncludeTypeInformation/ITI,NoTypeInformation/NTI,NoHeader" % _LP,
    "Export-Clixml": "Path | %s,InputObject,Depth,Encoding | Force,NoClobber/NoOverwrite" % _LP,
    "Export-Alias": "Path,Name | %s,As,Description,Scope | PassThru,Append,Force,NoClobber/NoOverwrite" % _LP,
    "Export-FormatData": " | Path/FilePath,%s,InputObject | Force,NoClobber,IncludeScriptBlock" % _LP,
    "Start-Transcript": "Path | %s,OutputDirectory | Append,Force,NoClobber/NoOverwrite,IncludeInvocationHeader,"
                        "UseMinimalHeader" % _LP,
    "Invoke-WebRequest": _WEB,
    "Invoke-RestMethod": _WEB,
    "Invoke-Expression": "Command | |",
    "Invoke-Command": "ScriptBlock,X1 | ComputerName/Cn,Session,Credential,FilePath/PSPath,ArgumentList/Args,"
                      "InputObject,HostName,VMName,VMId,ContainerId,JobName,ThrottleLimit,ConnectionUri,Port,"
                      "ConfigurationName,UserName,KeyFilePath | NoNewScope,AsJob,HideComputerName,UseSSL,"
                      "InDisconnectedSession,RunAsAdministrator",
    "Start-Job": "ScriptBlock,InitializationScript | FilePath,%s,ArgumentList/Args,Name,Credential,InputObject,"
                 "WorkingDirectory,PSVersion,DefinitionName | RunAs32" % _LP,
    "Start-ThreadJob": "ScriptBlock | FilePath,ArgumentList,Name,InitializationScript,InputObject,ThrottleLimit,"
                       "StreamingHost |",
    "Start-Process": "FilePath/PSPath/Path,ArgumentList/Args | Credential/RunAs,WorkingDirectory,"
                     "RedirectStandardError/RSE,RedirectStandardInput/RSI,RedirectStandardOutput/RSO,Verb,WindowStyle,"
                     "Environment | LoadUserProfile/Lup,NoNewWindow/nnw,PassThru,Wait,UseNewEnvironment",
    "Import-Module": "Name | FullyQualifiedName,Assembly,ModuleInfo,Prefix,Function,Cmdlet,Variable,Alias,"
                     "MinimumVersion/Version,MaximumVersion,RequiredVersion,ArgumentList/Args,Scope,PSSession,CimSession | "
                     "Global,PassThru,AsCustomObject,DisableNameChecking,NoClobber,Force,SkipEditionCheck,UseWindowsPowerShell",
    "New-Module": "Name,ScriptBlock | Function,Cmdlet,ArgumentList/Args | ReturnResult,AsCustomObject",
    "Set-Alias": "Name,Value | Description,Option,Scope | PassThru,Force",
    "New-Alias": "Name,Value | Description,Option,Scope | PassThru,Force",
    "Set-Variable": "Name,Value | Include,Exclude,Description,Option,Visibility,Scope | Force,PassThru,Append",
    "New-Variable": "Name,Value | Description,Option,Visibility,Scope | Force,PassThru",
    "New-PSDrive": "Name,PSProvider,Root | Description,Scope,Credential | Persist",
    "New-Object": "TypeName,ArgumentList/Args | Property,ComObject | Strict",
    "Join-Path": "Path/PSPath,ChildPath,AdditionalChildPath | Credential,Extension | Resolve",
    "Split-Path": "Path | %s,Credential | Qualifier,NoQualifier,Parent,Leaf,LeafBase,Extension,Resolve,IsAbsolute" % _LP,
    "Resolve-Path": "Path | %s,RelativeBasePath,Credential | Relative,Force" % _LP,
    "Convert-Path": "Path | %s | Force" % _LP,
    "Test-Path": "Path | %s,%s,PathType/Type,OlderThan,NewerThan | IsValid" % (_LP, _SEL),
    "Select-String": "Pattern,Path | %s,InputObject,Culture,Include,Exclude,Encoding,Context | Raw,SimpleMatch,"
                     "CaseSensitive,Quiet,List,NoEmphasis,NotMatch,AllMatches" % _LP,
    "Select-Object": "Property | InputObject,ExcludeProperty,ExpandProperty,Last,First,Skip,SkipLast,Index,SkipIndex | "
                     "Unique,CaseInsensitive,Wait",
    "Sort-Object": "Property | InputObject,Culture,Top,Bottom | Stable,Descending,Unique,CaseSensitive",
    "ForEach-Object": "Process | InputObject,Begin,End,RemainingScripts,MemberName,ArgumentList/Args,Parallel,"
                      "ThrottleLimit,TimeoutSeconds | AsJob,UseNewRunspace",
    "Get-Command": "Name | Verb,Noun,Module/PSSnapin,FullyQualifiedModule,CommandType/Type,TotalCount,ArgumentList/Args,"
                   "ParameterName,ParameterType | Syntax,ShowCommandInfo,All,ListImported,UseFuzzyMatching,"
                   "UseAbbreviationExpansion",
    "Get-Variable": "Name | Include,Exclude,Scope | ValueOnly",
    "Get-FileHash": "Path | %s,Algorithm,InputStream |" % _LP,
    "Write-Output": "InputObject | | NoEnumerate",
    "Write-Host": "Object/Msg/Message | Separator,ForegroundColor,BackgroundColor | NoNewline",
    "Out-Null": " | InputObject |",
    "Add-Type": "TypeDefinition | %s,Path,AssemblyName/AN,MemberDefinition,Name,Namespace,UsingNamespace,Language,"
                "ReferencedAssemblies/RA,OutputAssembly/OA,OutputType/OT,CompilerOptions | PassThru,IgnoreWarnings" % _LP,
    "Invoke-Item": "Path | %s,%s |" % (_LP, _SEL),
    "Get-Location": " | PSProvider,PSDrive,StackName | Stack",
    "Trace-Command": "Name,Expression/Command,Option | InputObject,ArgumentList/Args,ListenerOption,FilePath/PSPath/Path | "
                     "Force,Debugger,PSHost",
    "Set-TraceSource": "Name,Option | ListenerOption,FilePath/PSPath/Path,RemoveListener,RemoveFileListener | Force,"
                       "Debugger,PSHost,PassThru",
    "Send-MailMessage": "To,Subject,Body,SmtpServer | From,Attachments/PSPath,Cc,Bcc,Credential,Encoding,Port,Priority,"
                        "ReplyTo | BodyAsHtml/BAH,UseSsl",
}.items()}

PS_ALIASES = dict(p.split("=") for p in """?=where-object %=foreach-object ac=add-content asnp=add-pssnapin
cat=get-content cd=set-location chdir=set-location clc=clear-content clear=clear-host clhy=clear-history cli=clear-item
clp=clear-itemproperty cls=clear-host clv=clear-variable cnsn=connect-pssession compare=compare-object copy=copy-item
cp=copy-item cpi=copy-item cpp=copy-itemproperty curl=invoke-webrequest cvpa=convert-path dbp=disable-psbreakpoint
del=remove-item diff=compare-object dir=get-childitem dnsn=disconnect-pssession ebp=enable-psbreakpoint
echo=write-output epal=export-alias epcsv=export-csv epsn=export-pssession erase=remove-item etsn=enter-pssession
exsn=exit-pssession fc=format-custom fhx=format-hex fl=format-list foreach=foreach-object ft=format-table
fw=format-wide gal=get-alias gbp=get-psbreakpoint gc=get-content gcb=get-clipboard gci=get-childitem gcm=get-command
gcs=get-pscallstack gdr=get-psdrive gerr=get-error ghy=get-history gi=get-item gin=get-computerinfo gjb=get-job
gl=get-location gm=get-member gmo=get-module gp=get-itemproperty gps=get-process gpv=get-itempropertyvalue
group=group-object gsn=get-pssession gsv=get-service gtz=get-timezone gu=get-unique gv=get-variable
gwmi=get-wmiobject h=get-history history=get-history icm=invoke-command iex=invoke-expression ihy=invoke-history
ii=invoke-item ipal=import-alias ipcsv=import-csv ipmo=import-module ipsn=import-pssession irm=invoke-restmethod
iwmi=invoke-wmimethod iwr=invoke-webrequest kill=stop-process lp=out-printer ls=get-childitem man=get-help help=get-help
md=mkdir mi=move-item mount=new-psdrive move=move-item mp=move-itemproperty mv=move-item nal=new-alias ndr=new-psdrive
ni=new-item nmo=new-module nsn=new-pssession nv=new-variable ogv=out-gridview oh=out-host popd=pop-location
ps=get-process pushd=push-location pwd=get-location r=invoke-history rbp=remove-psbreakpoint rcjb=receive-job
rcsn=receive-pssession rd=remove-item rdr=remove-psdrive ren=rename-item ri=remove-item rjb=remove-job rm=remove-item
rmdir=remove-item rmo=remove-module rni=rename-item rnp=rename-itemproperty rp=remove-itemproperty rsn=remove-pssession
rv=remove-variable rvpa=resolve-path rwmi=remove-wmiobject sajb=start-job sal=set-alias saps=start-process
sasv=start-service sbp=set-psbreakpoint sc=set-content scb=set-clipboard select=select-object set=set-variable
si=set-item sl=set-location sleep=start-sleep sls=select-string sort=sort-object sp=set-itemproperty spjb=stop-job
spps=stop-process spsv=stop-service start=start-process stz=set-timezone sv=set-variable swmi=set-wmiinstance
tee=tee-object trcm=trace-command type=get-content wget=invoke-webrequest where=where-object wjb=wait-job
write=write-output measure=measure-object""".split())
# Aliases only some PowerShells have (`rm` is Remove-Item on Windows, /bin/rm elsewhere): read as the cmdlet when
# the words are ones it takes, else as the program
PS_ALSO_PROGRAMS = set("""cat clear compare cp curl diff kill ls man mount mv ps rm rmdir sc sleep sort start tee wget
write mkdir""".split())
PS_WEB_ALIASES = {"curl", "wget"}

# Cmdlets that print, compute or show: no file, no program, no variable
PS_QUIET = set("""get-acl get-alias get-authenticodesignature get-callstack get-cimclass get-computerinfo get-culture
get-date get-diagnostics get-error get-event get-eventlog get-winevent get-executionpolicy get-filehash get-formatdata
get-help get-history get-host get-hotfix get-installedmodule get-installedpsresource get-itemproperty
get-itempropertyvalue get-job get-localuser get-localgroup get-member get-module get-netadapter get-netipaddress
get-nettcpconnection get-netudpendpoint get-package get-packageprovider get-packagesource get-process get-psbreakpoint
get-pscallstack get-psdrive get-psprovider get-psrepository get-psresourcerepository get-pssession get-random
get-runspace get-scheduledtask get-securerandom get-service get-timezone get-tracesource get-typedata get-uiculture
get-unique get-uptime get-verb get-volume get-disk get-partition get-dnsclientcache resolve-dnsname
compare-object convertfrom-clixml convertfrom-csv convertfrom-json convertfrom-markdown convertfrom-stringdata
convertto-clixml convertto-csv convertto-html convertto-json convertto-xml format-custom format-hex format-list
format-table format-wide group-object import-clixml import-csv import-powershelldatafile join-string measure-object
new-guid new-timespan new-temporaryfile out-default out-host out-string select-xml show-markdown start-sleep
stop-transcript test-connection test-json test-netconnection wait-job receive-job wait-process write-debug write-error
write-information write-progress write-verbose write-warning clear-host set-strictmode update-list
where-object sort-object select-object get-command get-location join-path split-path resolve-path convert-path
test-path out-null write-output write-host""".split())
# …of which these reach a machine they are given the name of; the others may, by these parameters
PS_REACH = {"resolve-dnsname", "test-connection", "test-netconnection"}
PS_HOST_PARAMS = "computername cn cimsession session targetname hostname server servername vmname connectionuri".split()
PS_LOCAL_RE = re.compile(r"(?i)(localhost|127\.0\.0\.1|::1|\.)\Z")
# Methods that read an address: `curl`
PS_WEB_METHODS = {x + y for x in ("downloadstring", "downloaddata", "openread", "getstring", "getbytearray", "getstream", "get")
                  for y in ("", "async", "taskasync")} - {"get"}
# Read as text files: `cat`
PS_READ_FILES = {"import-csv", "import-clixml", "format-hex", "import-powershelldatafile", "select-xml", "get-acl",
                 "get-authenticodesignature", "convertfrom-markdown", "show-markdown"}
# Cmdlets that write one file named by a parameter
PS_WRITE_ONE = {"export-csv": ("path",), "export-clixml": ("path",), "export-alias": ("path",),
                "export-formatdata": ("path",), "start-transcript": ("path", "outputdirectory"),
                "compress-archive": ("destinationpath",), "unblock-file": ("path",),
                "set-tracesource": ("filepath",)}
# Cmdlets the gate has no reading for, that run code, reach another machine or change how PowerShell reads commands
PS_CLOSED = {
    "add-pssnapin": "loads code", "invoke-history": "runs an earlier command",
    "invoke-cimmethod": "calls the system's management interface",
    "invoke-wmimethod": "calls the system's management interface", "set-wmiinstance": "calls the system's management "
    "interface", "enter-pssession": "opens another shell", "import-pssession": "imports commands",
    "import-alias": "gives commands other names", "update-typedata": "changes what values do",
    "update-formatdata": "changes what values do", "invoke-asworkflow": "runs code", "new-service": "installs a program",
    "set-service": "changes what a service runs", "register-scheduledtask": "runs a command later",
    "register-scheduledjob": "runs a command later", "new-scheduledtaskaction": "runs a command later",
    "set-scheduledtask": "runs a command later", "set-scheduledjob": "runs a command later", "invoke-dscresource":
    "runs code", "start-dscconfiguration": "runs code", "connect-pssession": "opens another shell",
    "receive-pssession": "runs in another shell", "restore-item": "writes files", "start-bitstransfer": "downloads files",
    "set-authenticodesignature": "writes a file", "export-pssession": "writes a module",
    "new-modulemanifest": "writes a file", "update-modulemanifest": "writes a file", "new-scriptfileinfo": "writes a file",
    "update-scriptfileinfo": "writes a file", "export-certificate": "writes a file", "export-pfxcertificate":
    "writes a file", "new-psscriptfileinfo": "writes a file", "update-psscriptfileinfo": "writes a file",
    "update-psmodulemanifest": "writes a file", "save-module": "writes files", "save-script": "writes files",
    "save-package": "writes files", "save-psresource": "writes files", "save-help": "writes files",
    "compress-psresource": "writes a file", "invoke-scriptanalyzer": "may rewrite the files it reads",
}

# .NET types whose static members only compute or read, and the members of the others that do
PS_PURE_TYPES = set("""string char int int16 int32 int64 long uint32 uint64 ulong uint ushort short byte sbyte bool boolean
double single float decimal bigint math mathf convert guid datetime datetimeoffset timespan version uri regex
bitconverter array object type enum nullable consolecolor stringcomparison text.encoding text.regularexpressions.regex
text.stringbuilder text.utf8encoding io.path globalization.cultureinfo numerics.biginteger random
collections.arraylist collections.hashtable collections.generic.list collections.generic.dictionary
collections.generic.hashset collections.generic.queue collections.generic.stack collections.queue collections.stack
collections.specialized.ordereddictionary diagnostics.stopwatch text.json.jsondocument text.json.jsonserializer
web.httputility net.webutility security.cryptography.sha256 security.cryptography.sha1 security.cryptography.md5
security.cryptography.sha512 security.cryptography.hashalgorithm security.cryptography.randomnumbergenerator
management.automation.semanticversion management.automation.psobject runtime.interopservices.runtimeinformation
runtime.interopservices.osplatform net.ipaddress stringsplitoptions io.searchoption environment.specialfolder
linq.enumerable xml.linq.xdocument xml.xmldocument xml psobject pscustomobject hashtable ordered datetimekind
management.automation.language.parser net.networkinformation.networkinterface xml.linq.xelement text.normalizationform
collections.generic.keyvaluepair tuple valuetuple io.memorystream io.stringreader io.stringwriter exception
argumentexception invalidoperationexception timezoneinfo buffer gc threading.thread""".split())
PS_PURE_STATIC = {
    "io.file": set("exists readalltext readalllines readallbytes readlines getattributes getlastwritetime "
                   "getlastwritetimeutc getcreationtime openread opentext".split()),
    "io.directory": set("exists getfiles getdirectories getfilesystementries enumeratefiles enumeratedirectories "
                        "enumeratefilesystementries getcurrentdirectory getparent getlastwritetime".split()),
    "environment": set("getenvironmentvariable getenvironmentvariables getfolderpath expandenvironmentvariables "
                       "getcommandlineargs getlogicaldrives".split()),
    "console": set("writeline write beep clear readline read readkey resetcolor".split()),
    "diagnostics.process": set("getprocesses getprocessesbyname getprocessbyid getcurrentprocess".split()),
    "io.compression.zipfile": {"openread"},
    "reflection.assembly": {"getexecutingassembly"},
    "diagnostics.fileversioninfo": {"getversioninfo"},
}
# …and those that write: which arguments are files written (w), deleted or moved away (d), made folders (m)
PS_FILE_CALLS = {
    ("io.file", "writealltext"): "w", ("io.file", "writealllines"): "w", ("io.file", "writeallbytes"): "w",
    ("io.file", "appendalltext"): "a", ("io.file", "appendalllines"): "a", ("io.file", "appendtext"): "a",
    ("io.file", "appendallbytes"): "a", ("io.file", "writealltextasync"): "w", ("io.file", "writealllinesasync"): "w",
    ("io.file", "writeallbytesasync"): "w", ("io.file", "appendalltextasync"): "a",
    ("io.file", "appendalllinesasync"): "a", ("io.file", "create"): "w", ("io.file", "createtext"): "w",
    ("io.file", "openwrite"): "w", ("io.file", "open"): "w", ("io.file", "setattributes"): "c",
    ("io.file", "setlastwritetime"): "c", ("io.file", "setcreationtime"): "c", ("io.file", "setunixfilemode"): "c",
    ("io.file", "delete"): "d", ("io.file", "move"): "dw", ("io.file", "copy"): "-w", ("io.file", "replace"): "dww",
    ("io.file", "encrypt"): "w", ("io.file", "decrypt"): "w", ("io.file", "createsymboliclink"): "l-",
    ("io.directory", "createsymboliclink"): "l-", ("io.directory", "createdirectory"): "m",
    ("io.directory", "delete"): "D", ("io.directory", "move"): "Dw",
    ("io.compression.zipfile", "extracttodirectory"): "-x", ("io.compression.zipfile", "createfromdirectory"): "-w",
    ("io.compression.zipfile", "open"): "w",
}
# Instance methods that only compute, whatever the value they are called on
PS_PURE_METHODS = set("""trim trimstart trimend split replace tolower toupper tolowerinvariant toupperinvariant substring
startswith endswith contains indexof lastindexof indexofany padleft padright tostring gettype equals compareto
tochararray insert remove normalize add addrange containskey containsvalue getenumerator toarray count append
appendline appendformat clear push pop peek enqueue dequeue sort reverse gethashcode adddays addhours addminutes
addseconds addmonths addyears addmilliseconds subtract touniversaltime tolocaltime toshortdatestring tolongdatestring
getbytes getstring getchars matches match ismatch groups next nextdouble nextbytes computehash getvalue trygetvalue
hasexited selectnodes selectsinglenode getattribute getelementsbytagname elements element descendants attribute
isassignablefrom getproperties getproperty getmembers getmethods stop start_ restart reset waitforexit close dispose
flush refresh createelement appendchild setattribute removeattribute innertext first last where_ exists find findall
findindex foreach_ removeat removeall toolower item keys values setvalue getlength union unionwith intersectwith
exceptwith isinrole copyto_ clone tobytearray makerelativeuri getleftpart getcomponents enumeratearray enumerateobject
getint32 getrawtext parse readtoend readline set_item tryadd tounixtimeseconds tounixtimemilliseconds""".split()) - {"start_", "where_", "foreach_", "copyto_"}
PS_VERB_RE = re.compile(r"^[a-z]+-[a-z][a-z0-9]*$", re.I)
PS_TOOLS = set("""git gh glab node nodejs npm npx pnpm pnpx yarn bun bunx deno cohorte bash sh zsh docker docker-compose
podman kubectl python python3 py pip pip3 uv tsc eslint prettier vitest jest playwright cargo go dotnet make cmake
wsl cmd pwsh powershell curl wget tar terraform prisma wrangler vercel netlify supabase turbo nx vite next hub
corepack ruby perl php composer java mvn gradle tsx ts-node code""".split())
