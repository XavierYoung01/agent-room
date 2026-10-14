// A native, stable TCC responsible application. Do not exec() the versioned CLI:
// keep the app parent alive, and signal only the Runner, never its Agent group.
#import <Cocoa/Cocoa.h>
#import <dirent.h>
#import <errno.h>
#import <signal.h>
#import <sys/wait.h>
#import <time.h>
#import <unistd.h>

static volatile sig_atomic_t childPID = 0;
static volatile sig_atomic_t stopSignal = 0;
static void forwardSignal(int sig) {
    stopSignal = sig;
    if (childPID > 0) kill(childPID, sig);
}

static double monotonicSeconds(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return now.tv_sec + now.tv_nsec / 1e9;
}

static void emit(NSDictionary *value) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
    fwrite(data.bytes, 1, data.length, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}

static int probe(const char *path) {
    // Match the setsid boundary used by detached provider wrappers.
    if (setsid() < 0 && errno != EPERM) return 70;
    errno = 0;
    DIR *directory = opendir(path);
    int code = errno;
    if (directory) {
        errno = 0;
        (void)readdir(directory);
        code = errno;
        closedir(directory);
    }
    emit(@{@"kind": @"directory-access", @"ok": @(directory != NULL && code == 0),
           @"errno": @(code), @"pid": @(getpid())});
    return directory != NULL && code == 0 ? 0 : 77;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc == 3 && strcmp(argv[1], "--probe-child") == 0) return probe(argv[2]);
        BOOL isProbe = argc == 3 && strcmp(argv[1], "--probe") == 0;
        BOOL isRun = argc >= 2 && strcmp(argv[1], "--run") == 0;
        if (!isProbe && !isRun) {
            if (argc != 1) {
                fprintf(stderr, "Use --run [--workspace-root PATH] or --probe PATH\n");
                return 64;
            }
            [NSApplication sharedApplication];
            [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
            [NSApp activateIgnoringOtherApps:YES];
            NSAlert *alert = [[NSAlert alloc] init];
            alert.messageText = @"Agent Room Runner";
            alert.informativeText = @"Allow this app in System Settings > Privacy & Security > Full Disk Access to enable unattended access to your work folders and external drives. This window does not start or stop Agents.";
            [alert addButtonWithTitle:@"Open Settings"];
            [alert addButtonWithTitle:@"Close"];
            if ([alert runModal] == NSAlertFirstButtonReturn)
                [[NSWorkspace sharedWorkspace] openURL:[NSURL URLWithString:@"x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"]];
            return 0;
        }
        if (isRun) {
            // No arbitrary command proxy and no daemonising 'runner start'.
            for (int i = 2; i < argc; i += 2) {
                if (strcmp(argv[i], "--workspace-root") != 0 || i + 1 == argc || argv[i + 1][0] != '/') {
                    fprintf(stderr, "Expected --workspace-root with an absolute directory\n");
                    return 64;
                }
            }
        }
        NSString *app = NSBundle.mainBundle.bundlePath;
        NSString *executable = isProbe ? NSBundle.mainBundle.executablePath
            : [app stringByAppendingPathComponent:@"Contents/Helpers/hapi"];
        NSMutableArray<NSString *> *arguments = [NSMutableArray arrayWithObject:executable];
        if (isProbe) [arguments addObjectsFromArray:@[@"--probe-child", @(argv[2])]];
        else {
            [arguments addObjectsFromArray:@[@"runner", @"start-sync"]];
            for (int i = 2; i < argc; i++) [arguments addObject:@(argv[i])];
        }
        char **childArgs = calloc(arguments.count + 1, sizeof(char *));
        for (NSUInteger i = 0; i < arguments.count; i++) childArgs[i] = strdup(arguments[i].UTF8String);
        struct sigaction action = {0};
        action.sa_handler = forwardSignal;
        sigemptyset(&action.sa_mask);
        sigaction(SIGTERM, &action, NULL);
        sigaction(SIGINT, &action, NULL);
        sigaction(SIGHUP, &action, NULL);
        pid_t pid = fork();
        if (pid < 0) { perror("fork"); return 71; }
        if (pid == 0) {
            signal(SIGTERM, SIG_DFL); signal(SIGINT, SIG_DFL); signal(SIGHUP, SIG_DFL);
            if (!isProbe) {
                setenv("HAPI_DISABLE_VERSION_HANDOFF", "1", 1);
                setenv("HAPI_RUNNER_SUPERVISED", "1", 1);
            }
            execv(childArgs[0], childArgs);
            perror("Runner executable");
            _exit(71);
        }
        childPID = pid;
        if (stopSignal) kill(pid, stopSignal);
        for (NSUInteger i = 0; i < arguments.count; i++) free(childArgs[i]);
        free(childArgs);
        int status = 0;
        if (isProbe) {
            // Never let a background OS prompt look like an endless Agent turn.
            BOOL finished = NO;
            double deadline = monotonicSeconds() + 10;
            while (monotonicSeconds() < deadline) {
                pid_t result = waitpid(pid, &status, WNOHANG);
                if (result == pid) { finished = YES; break; }
                if (result < 0 && errno != EINTR) return 71;
                usleep(100000);
            }
            if (!finished) {
                kill(pid, SIGKILL);
                while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
                emit(@{@"kind": @"directory-access", @"ok": @NO, @"reason": @"access-check-timed-out"});
                return 75;
            }
        } else {
            while (waitpid(pid, &status, 0) < 0) { if (errno != EINTR) return 71; }
        }
        childPID = 0;
        return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
    }
}
