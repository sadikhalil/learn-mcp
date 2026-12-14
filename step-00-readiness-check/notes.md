Readiness checking for all 7 steps :
## step 1 
git and github: forked the repo learn-MCP , cloned it to github desktop , checked the diff , pull and push request , made changes in vs code and saw them in  github desktop diff , commited added summary and pushed , also visible on git . 
step 1 passed 
## step 2 :Terminal check
 node --version
v25.2.1
PS C:\Users\User> npm --version
11.6.4
PS C:\Users\User> git --version
git version 2.52.0.windows.1
PS C:\Users\User> $env:STOCKROOM_ENV = "dev"
PS C:\Users\User> echo $env:STOCKROOM_ENV
dev
## on a random terminal the env output was none . 
cf v0.15.0 was installed and ran successfully. 
step 2 also passed 
## step 3: typescript 
1st answer: sku and positive whole quantity are required , the figure 2.5 is not a whole number so it wouldn't be parced . 
2nd answer: fetch is just an http request , and await is that , before the whole fethcing is done the function should wait and then move  for next step . 
3rd answer: stock service answered 404 , means not found / not available 
## step 4:HTTPS , JSON AND APIs 
status code : HTTP/1.1 200 OK 
Content-Type: application/json; charset=utf-8     
default_branch : main 
if repo dont exist : 404 
passed step 4 
## step 5 : sql basics 
 result : karachi foods , order total 200+300 = 500 , where set the rule that order above 100 would be counted , so as lahore traders have order total less than 100 , they are left . 
 ## step 6: keeping secrte safe 
worker read neon_url locally from dev.vars and on deployment it reads from cloufdlare secretes , if i've just made my key public , i would revoke or rotate it , means i would make a new key , remove the 1st one and would add the new one in secrets 
## step 7 : working with ai in a project 
forked , local folder access to open code and permission is set to ask for any task 

step 00 - readiness check , all completed . 
