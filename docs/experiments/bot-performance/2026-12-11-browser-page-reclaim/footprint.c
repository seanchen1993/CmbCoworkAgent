// macOS physical footprint of an Electron process tree. Output is bytes, process count.
#include <libproc.h>
#include <sys/resource.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static unsigned long long bytes;
static unsigned count;

static void visit(pid_t pid) {
    if (pid == getpid()) return;
    struct rusage_info_v2 info;
    if (proc_pid_rusage(pid, RUSAGE_INFO_V2, (rusage_info_t *)&info) != 0) return;
    bytes += info.ri_phys_footprint;
    ++count;
    pid_t children[256];
    int length = proc_listpids(PROC_PPID_ONLY, pid, children, sizeof(children));
    if (length >= (int)sizeof(children)) exit(2);
    for (int i = 0; i < length / (int)sizeof(pid_t); ++i) visit(children[i]);
}

int main(int argc, char **argv) {
    if (argc != 2 || atoi(argv[1]) <= 0) return 1;
    visit(atoi(argv[1]));
    if (count == 0) return 2;
    printf("%llu %u\n", bytes, count);
    return 0;
}
