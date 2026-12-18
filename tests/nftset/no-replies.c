// Process-local test fixture. Suppress only the test worker's Netlink
// datagrams. recv() on its real socket must time out under the module's
// SO_RCVTIMEO setting. All HTTP and DNS traffic uses the normal syscall.
#define _GNU_SOURCE
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

ssize_t sendto(int fd, const void *buf, size_t size, int flags,
               const struct sockaddr *addr, socklen_t len) {
    if (addr && addr->sa_family == AF_NETLINK) return size;
    return syscall(SYS_sendto, fd, buf, size, flags, addr, len);
}
