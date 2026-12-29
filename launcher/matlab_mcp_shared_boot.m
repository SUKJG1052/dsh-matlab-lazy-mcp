function matlab_mcp_shared_boot()
%MATLAB_MCP_SHARED_BOOT Prepare an idle, shared MATLAB command prompt.
%   Called once from the launcher's `matlab -nodesktop -wait -r ...`.
%   Status goes to files because detached nodesktop MATLAB does not have a
%   usable stdout stream.  Returning from this function leaves MATLAB at its
%   normal command prompt so the MCP connector can service tool calls.

stateDir = getenv('MATLAB_MCP_LAUNCHER_STATE');
if isempty(stateDir)
    error('matlab_mcp_launcher:MissingStateDir', ...
        'MATLAB_MCP_LAUNCHER_STATE is not set.');
end

readyFile = fullfile(stateDir, 'shared_matlab.ready');
statusFile = fullfile(stateDir, 'shared_matlab.boot_status.txt');

% Generation number of this launch, handed over by the launcher through the
% environment.  It is informational for humans and lets the holder reject
% STOP requests from older launchers.  A missing or unparsable value keeps
% the session usable: the READY line is still written, with gen=-1.
genValue = -1;
genText = getenv('MATLAB_MCP_LAUNCHER_GEN');
if ~isempty(genText)
    genParsed = str2double(genText);
    if isfinite(genParsed) && genParsed >= 0 && genParsed == floor(genParsed)
        genValue = genParsed;
    end
end

if isfile(readyFile)
    delete(readyFile);
end

statusId = fopen(statusFile, 'w');
if statusId ~= -1
    fprintf(statusId, 'BOOTING pid=%d time=%s\n', ...
        feature('getpid'), char(datetime('now', 'Format', 'yyyy-MM-dd''T''HH:mm:ss')));
    fclose(statusId);
end

try
    % Prefer the persistent MPM registration.  This in-process fallback keeps
    % the launcher usable if the add-on catalog has not been refreshed yet;
    % it does not modify pathdef.m, startup.m, or any installed file.
    if isempty(which('shareMATLABSession'))
        appDataRoot = getenv('APPDATA');
        if isempty(appDataRoot)
            userProfile = getenv('USERPROFILE');
            if ~isempty(userProfile)
                appDataRoot = fullfile(userProfile, 'AppData', 'Roaming');
            end
        end
        addonsRoot = fullfile(appDataRoot, 'MathWorks', 'MATLAB Add-Ons');
        % Add-On folders are versioned (`<Name>@<version>`), so the fallback
        % resolves the highest installed version of each expected Add-On
        % instead of pinning the version that happened to be current when
        % this script was written.
        addonPrefixes = { ...
            'MATLABMCPServerToolbox', ...
            'MATLABAgenticToolkit0x3AMATLABCoreTools', ...
            'Simulink_Agentic_Toolkit'};
        fallbackRoots = cell(1, 2 * numel(addonPrefixes));
        fallbackCount = 0;
        missingAddons = cell(1, numel(addonPrefixes));
        missingCount = 0;
        for k = 1:numel(addonPrefixes)
            latestRoot = pickLatestAddon(addonsRoot, [addonPrefixes{k} '@*']);
            if isempty(latestRoot)
                missingCount = missingCount + 1;
                missingAddons{missingCount} = addonPrefixes{k};
                continue;
            end
            fallbackCount = fallbackCount + 1;
            fallbackRoots{fallbackCount} = latestRoot;
            if strcmp(addonPrefixes{k}, 'Simulink_Agentic_Toolkit')
                fallbackCount = fallbackCount + 1;
                fallbackRoots{fallbackCount} = fullfile(latestRoot, 'tools');
            end
        end
        fallbackRoots = fallbackRoots(1:fallbackCount);
        if isempty(fallbackRoots)
            % Nothing on the path and no fallback Add-On at all: say exactly
            % what is missing and where it was looked for, instead of letting
            % the undefined-function error look like a generic failure.
            error('matlab_mcp_shared_boot:MissingAddons', '%s', sprintf( ...
                ['shareMATLABSession is not on the MATLAB path and none of the ' ...
                 'fallback Add-Ons was found under %s. Missing Add-Ons: %s. ' ...
                 'Install them or refresh the Add-On registration.'], ...
                addonsRoot, strjoin(missingAddons(1:missingCount), ', ')));
        end
        for k = 1:numel(fallbackRoots)
            if isfolder(fallbackRoots{k})
                addpath(fallbackRoots{k});
            end
        end
    end

    t0 = tic;
    shareMATLABSession();
    shareSeconds = toc(t0);
catch e
    statusId = fopen(statusFile, 'a');
    if statusId ~= -1
        fprintf(statusId, 'SHARE_ERROR pid=%d %s\n', ...
            feature('getpid'), e.message);
        fclose(statusId);
    end
    writeAtomicTextFile(readyFile, sprintf('ERROR pid=%d %s\n', feature('getpid'), e.message));
    return;
end

statusId = fopen(statusFile, 'a');
if statusId ~= -1
    fprintf(statusId, 'SHARE_OK seconds=%.2f which_share=%s\n', ...
        shareSeconds, which('shareMATLABSession'));
    fclose(statusId);
end

writeAtomicTextFile(readyFile, sprintf('READY pid=%d gen=%d time=%s mode=nodesktop\n', ...
    feature('getpid'), genValue, char(datetime('now', 'Format', 'yyyy-MM-dd''T''HH:mm:ss'))));

% Return to the idle MATLAB command prompt; the holder keeps stdin open.
end

function writeAtomicTextFile(targetFile, textContent)
%WRITEATOMICTEXTFILE Atomically write text via a sibling .tmp file and movefile.
tmpFile = [targetFile '.tmp'];
fid = fopen(tmpFile, 'w');
if fid ~= -1
    fprintf(fid, '%s', textContent);
    fclose(fid);
    [ok, ~, ~] = movefile(tmpFile, targetFile, 'f');
    if ok
        return;
    end
    if isfile(tmpFile)
        delete(tmpFile);
    end
end
fid = fopen(targetFile, 'w');
if fid ~= -1
    fprintf(fid, '%s', textContent);
    fclose(fid);
end
end

function latestRoot = pickLatestAddon(addonsRoot, namePattern)
%PICKLATESTADDON Highest-version installed Add-On folder for a name pattern.
%   Add-On folders are named `<Name>@<version>`, for example
%   `MATLABMCPServerToolbox@0.5.0`.  The version suffix is compared as
%   numeric components (so 0.10.0 outranks 0.9.0) rather than as text, so a
%   later Add-On upgrade keeps resolving without editing this script.
%   Returns '' when no installed folder matches; the caller reports that
%   Add-On name as missing.

latestRoot = '';
if isempty(addonsRoot) || ~isfolder(addonsRoot)
    return;
end
entries = dir(fullfile(addonsRoot, namePattern));
latestVersion = [];
for k = 1:numel(entries)
    if ~entries(k).isdir
        continue;
    end
    candidateVersion = addonVersion(entries(k).name);
    if isempty(candidateVersion)
        continue;
    end
    if isempty(latestVersion) || isNewerVersion(candidateVersion, latestVersion)
        latestVersion = candidateVersion;
        latestRoot = fullfile(addonsRoot, entries(k).name);
    end
end
end

function versionParts = addonVersion(folderName)
%ADDONVERSION Numeric components of an Add-On folder name version suffix.
%   `Name@1.2.3` -> [1 2 3]; [] when the folder carries no numeric version.

versionParts = [];
atSign = find(folderName == '@', 1, 'last');
if isempty(atSign) || atSign == numel(folderName)
    return;
end
versionText = regexp(folderName(atSign + 1:end), '^\d+(\.\d+)*', 'match', 'once');
if isempty(versionText)
    return;
end
versionParts = str2double(strsplit(versionText, '.'));
end

function tf = isNewerVersion(candidate, current)
%ISNEWERVERSION True when dotted numeric version CANDIDATE is newer than CURRENT.

tf = false;
componentCount = max(numel(candidate), numel(current));
for k = 1:componentCount
    if k <= numel(candidate)
        left = candidate(k);
    else
        left = 0;
    end
    if k <= numel(current)
        right = current(k);
    else
        right = 0;
    end
    if left ~= right
        tf = left > right;
        return;
    end
end
end
