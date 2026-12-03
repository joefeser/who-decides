#include <assert.h>
#include <arpa/inet.h>
#include <errno.h>
#include <netdb.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
int main(void) {
 struct sockaddr_in a={.sin_len=sizeof(a),.sin_family=AF_INET,.sin_port=htons(443)};
 inet_pton(AF_INET,"192.0.2.1",&a.sin_addr);
 int fd=socket(AF_INET,SOCK_DGRAM,0); assert(fd>=0);
 assert(connect(fd,(void*)&a,sizeof(a))==-1 && errno==EPERM);
 assert(sendto(fd,"x",1,0,(void*)&a,sizeof(a))==-1 && errno==EPERM);
 struct iovec v={.iov_base="x",.iov_len=1}; struct msghdr m={.msg_name=&a,.msg_namelen=sizeof(a),.msg_iov=&v,.msg_iovlen=1};
 assert(sendmsg(fd,&m,0)==-1 && errno==EPERM); close(fd);
 fd=socket(AF_INET,SOCK_STREAM,0); assert(fd>=0);
 sa_endpoints_t e={.sae_dstaddr=(void*)&a,.sae_dstaddrlen=sizeof(a)};
 assert(connectx(fd,&e,SAE_ASSOCID_ANY,0,0,0,0,0)==-1 && errno==EPERM); close(fd);
 struct addrinfo *result=0; assert(getaddrinfo("native-audit.invalid",0,0,&result)!=0);
 write(1,"PASS native socket/DNS canaries\n",31);
}
